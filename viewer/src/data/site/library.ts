// src/data/site/library.ts
// 静的サイトでの問い合わせの窓口: サーバの API と同じ答えを、小片から組み立てる。
//
// 注意:
// - 通信(Read)は外から渡す。ブラウザでは worker.ts、照合では tests/site.check.ts。
// - 関連記事の点数と理由の式は wu/atlas/query.py の related / _shared と同じ。
//   どの記事を挙げるかだけは、書き出しのときに決めてある(rel の棚)。

import type { Article, Brief, Option, Related, SearchHit, Stop } from '../api.ts'
import { Varints, inflate } from './codec.ts'
import { Graph } from './graph.ts'
import type { Place } from './graph.ts'
import { Names } from './names.ts'
import type { Found } from './names.ts'
import { Hops, Router } from './route.ts'
import type { Rule, Two } from './route.ts'
import { Shelf } from './shelf.ts'
import type { Read } from './shelf.ts'

/** 読めるデータの形式の版(wu/atlas/site.py の FORMAT と揃える)。 */
export const FORMAT = 3

export interface Head {
  format: number
  version: string
  /** 元にしたダンプの日付(YYYY-MM-DD。分からなければ無い)。 */
  dump_date?: string
  /** 星の位置の区切り(明るい順の何番目までか)。 */
  pos: number[]
  /** リンクのブロックの大きさ。 */
  block: number
  shelves: Record<string, number[]>
}

const SHARED_CAP = 20_000
const SHARED_MAX = 3000
const LINKS = 150
const STOP_LINKS = 60
const ALTERNATIVES = 2
const QUIET_CAPS = [150, 600, 5000]
const TWO_STEP = 3
const TWO_LEVELS = 4

type Picks = Record<'any' | 'known', [id: number, title: string, galaxy: number][]>

/** 昇順の 2 つの列に共通する値。 */
function common(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out: number[] = []
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) {
      out.push(a[i])
      i++
      j++
    } else if (a[i] < b[j]) i++
    else j++
  }
  return out
}

const has = (sorted: Int32Array, v: number): boolean => {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] < v) lo = mid + 1
    else hi = mid
  }
  return sorted[lo] === v
}

/** 重みの段階ごとに、記事の番号が並ぶ(wu/atlas/site.py の _encode_two)。空なら、表を持たない記事。 */
function parseTwo(b: Uint8Array): Two | null {
  const v = new Varints(b)
  const ids: number[] = []
  const low: number[] = []
  for (let k = 0; k < TWO_LEVELS; k++) {
    for (let n = v.next(), x = 0; n > 0; n--) {
      ids.push(x += v.next())
      low.push(k * TWO_STEP)
    }
  }
  return ids.length ? { ids, low } : null
}

const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i])

export class Library {
  private readonly g: Graph
  private readonly read: Read
  private readonly names: Names
  private readonly router: Router
  private readonly rel: Shelf<{ b: Uint8Array; rows: number }>
  private readonly two: Shelf<Two | null>
  private hops: Promise<Hops> | null = null
  private pool: Promise<Picks> | null = null

  constructor(read: Read, head: Head, places: Place[], indeg: Int32Array, cross: Uint8Array) {
    this.read = read
    this.g = new Graph(read, head.shelves, head.block, places, indeg, cross)
    this.names = new Names(this.g, read, head.shelves)
    this.router = new Router(this.g, id => this.twoSteps(id))
    this.two = new Shelf(read, 'two', head.shelves.two, parseTwo)
    this.rel = new Shelf(read, 'rel', head.shelves.rel, (b, _first, rows) => ({ b, rows }))
  }

  private check(id: number): void {
    if (!(id >= 0 && id < this.g.n)) throw new Error(`記事 ${id} は存在しません`)
  }

  private async briefs(ids: number[]): Promise<Brief[]> {
    const title = await this.names.titles(ids)
    return ids.map(id => ({ id, title: title(id), galaxy: this.g.galaxy[id] }))
  }

  async brief(id: number): Promise<Brief> {
    this.check(id)
    return (await this.briefs([id]))[0]
  }

  async lookup(title: string): Promise<Brief> {
    const id = await this.names.lookup(title)
    if (id === null) throw new Error('その名前の記事はありません')
    return this.brief(id)
  }

  async titles(galaxy: number): Promise<string[]> {
    const { start, n } = this.g.places[galaxy]
    const ids = Array.from({ length: n }, (_, i) => start + i)
    const title = await this.names.titles(ids)
    return ids.map(title)
  }

  async search(q: string, limit: number, live: () => void = () => {}, early: (h: SearchHit[]) => void = () => {}): Promise<SearchHit[]> {
    const show = async (hits: Found[]): Promise<SearchHit[]> => {
      const found = await this.briefs(hits.map(h => h.id))
      return found.map((b, i) => (hits[i].via ? { ...b, via: q.trim() } : b))
    }
    let done = false
    const hits = await this.names.search(q, limit, live, f => void show(f).then(h => done || early(h), () => undefined))
    const all = await show(hits)
    done = true
    return all
  }

  /** 行き先の候補(書き出しのときに選んだ中から)。 */
  async picks(n: number, known: boolean): Promise<Brief[]> {
    this.pool ??= this.read('picks.json').then(b => JSON.parse(new TextDecoder().decode(b)) as Picks)
      .catch((e: unknown) => {
        this.pool = null
        throw e
      })
    const all = (await this.pool)[known ? 'known' : 'any']
    const chosen = new Set<number>()
    while (chosen.size < Math.min(n, all.length)) chosen.add(Math.floor(Math.random() * all.length))
    return [...chosen].map(i => ({ id: all[i][0], title: all[i][1], galaxy: all[i][2] }))
  }

  // ---- 先読み ----------------------------------------------------------------

  /** 記事と航路で必ず使う目次。 */
  async warm(): Promise<void> {
    await Promise.all([this.g.out.open(), this.g.in.open(), this.rel.open(), this.names.open(), this.two.open()])
  }

  /** a を出発地とする航路で最初に読むもの(リンクと 2 歩先の表。合わせて約 30 KB)。 */
  async prepare(a: number): Promise<void> {
    this.check(a)
    await Promise.all([this.g.out.of([a]), this.twoSteps(a)])
  }

  // ---- 記事 ------------------------------------------------------------------

  async article(id: number, live: () => void = () => {}): Promise<Article> {
    this.check(id)
    const { g } = this
    const [out, inn, outdeg, rel] = await Promise.all([
      g.out.of([id]).then(f => f(id)), g.in.of([id]).then(f => f(id)), g.outdeg(),
      this.rel.open().then(() => this.rel.rows([id])),
    ])
    live()
    const ids = this.relatedIds(id, out, inn, rel(id))
    // 題名は後で使う。相手が分かった時点で、リンクと一緒に読み始める。
    const [outOf, inOf] = await Promise.all([g.out.of(ids), g.in.of(ids), this.names.raw([id, ...ids])])
    live()

    // 共通点とその重み: 同じ記事へ言及しているか / 同じ記事から言及されているか。
    const weights = (list: Int32Array, deg: Int32Array, scale: number): Map<number, number> => {
      let m = [...list].filter(v => deg[v] <= SHARED_CAP && !g.isCross(v))
      if (m.length > SHARED_MAX) m = m.sort((a, b) => deg[a] - deg[b] || a - b).slice(0, SHARED_MAX)
      return new Map(m.map(v => [v, scale / Math.log(2 + deg[v])]))
    }
    const wOut = weights(out, g.indeg, 1)
    const wIn = weights(inn, outdeg, 25 / (25 + out.length))
    const mutual = common(out, inn)

    const found = ids.map(j => {
      const shared: [via: number, w: number][] = []
      for (const v of common(out, outOf(j))) if (wOut.has(v)) shared.push([v, wOut.get(v) as number])
      for (const v of common(inn, inOf(j))) if (wIn.has(v)) shared.push([v, wIn.get(v) as number])
      const to = has(out, j)
      const from = has(inn, j)
      let score = shared.reduce((s, [, w]) => s + w, 0) + (to ? 0.6 : 0) + (from ? 0.4 : 0)
      score /= Math.sqrt(outdeg[j] + 2 * Math.sqrt(g.indeg[j]) + 25)
      if (to && from) score *= 2
      // 理由として見せるのは、珍しいだけでなく多少は知られた共通点。
      const known = ([v, w]: [number, number]): number => w * Math.min(1, g.indeg[v] / 40)
      const why = [...new Set(shared.sort((a, b) => known(b) - known(a)).map(([v]) => v))]
        .filter(v => v !== id && v !== j).slice(0, 3)
      const link: Related['link'] = to && from ? 'both' : to ? 'out' : from ? 'in' : 'none'
      return { j, score, link, why }
    }).sort((a, b) => b.score - a.score)

    const title = await this.names.titles([id, ...ids, ...found.flatMap(f => f.why)])
    const at = new Map(found.map((f, k) => [f.j, k]))
    const web = new Map<number, [number, number]>()
    found.forEach((f, k) => {
      for (const v of outOf(f.j)) {
        const m = at.get(v)
        if (m !== undefined && m !== k) web.set(Math.min(k, m) * 100 + Math.max(k, m), [Math.min(k, m), Math.max(k, m)])
      }
    })
    return {
      id, title: title(id), galaxy: g.galaxy[id],
      out: out.length, in: inn.length, mutual: mutual.length,
      related: found.map(f => ({
        id: f.j, title: title(f.j), galaxy: g.galaxy[f.j],
        score: Math.round((f.score / found[0].score) * 1000) / 1000, link: f.link, shared: f.why.map(title),
      })),
      web: [...web].sort(([a], [b]) => a - b).map(([, pair]) => pair),
      links: g.famous(out, LINKS),
    }
  }

  /** 関連記事の行を読む: リンクの相手なら(両方向を合わせた表の)何番目か、ほかは番号の差。 */
  private relatedIds(
    id: number, out: Int32Array, inn: Int32Array, [piece, row]: [{ b: Uint8Array; rows: number }, number],
  ): number[] {
    const v = new Varints(piece.b)
    for (let r = 0; r < row; r++) for (let n = v.next() + v.next(); n > 0; n--) v.next()
    const near = v.next()
    const far = v.next()
    const all = Int32Array.from(new Set([...out, ...inn])).sort()
    const ids: number[] = []
    for (let i = 0, k = 0; i < near; i++) ids.push(all[(k += v.next())])
    for (let i = 0, x = id; i < far; i++) ids.push((x += v.signed()))
    return ids
  }

  // ---- 航路 ------------------------------------------------------------------

  /** 最短の道だけの一覧。 */
  async routes(a: number, b: number, live: () => void = () => {}): Promise<Option[]> {
    this.check(a)
    this.check(b)
    if (a === b) throw new Error('出発地と目的地が同じです')
    const first = await this.router.find(a, b, { avoid: true }, live)
      ?? await this.router.find(a, b, { avoid: false }, live) // 交差点を避けると道が無い
    if (!first) throw new Error('リンクをたどって行ける道がありません')
    return [{ key: 'short', stops: await this.stops(first) }]
  }

  /** 交差点を避けられるか(避けると道が無いときだけ、最短の道が交差点を通る)。 */
  private avoidable(paths: number[][]): boolean {
    return !paths.some(p => p.slice(1, -1).some(v => this.g.isCross(v)))
  }

  /** 別の道・有名な記事を通らない道(first = 最短の道は含めない)。見つかるたびに、そこまでの一覧を渡す。 */
  async others(
    a: number, b: number, first: number[], found: (o: Option[]) => void = () => {}, live: () => void = () => {},
  ): Promise<Option[]> {
    const avoid = this.avoidable([first])
    const options: Option[] = []
    const paths = [first]
    const add = async (key: string, path: number[]): Promise<void> => {
      if (paths.some(p => same(p, path))) return
      paths.push(path)
      options.push({ key, stops: await this.stops(path) })
      found([...options])
    }
    const banned = new Set<number>()
    for (let k = 1, last = first; k <= ALTERNATIVES; k++) {
      for (const v of last.slice(1, -1)) banned.add(v)
      const rule: Rule = { avoid, banned, indirect: true, limit: first.length }
      const path = await this.router.find(a, b, rule, live)
      if (!path) break
      await add(`alt${k}`, path)
      last = path
    }
    for (const cap of QUIET_CAPS) {
      const path = await this.router.find(a, b, { avoid, cap, indirect: true }, live)
      if (path) {
        await add('quiet', path)
        break
      }
    }
    return options
  }

  /** 話題をつたう道。known(すでに出した道)のどれかが最もなだらかなら null。 */
  async near(a: number, b: number, known: number[][], live: () => void = () => {}): Promise<Option | null> {
    this.hops ??= this.read('hop.bin').then(inflate).then(x => this.parseHops(x)).catch((e: unknown) => {
      this.hops = null
      throw e
    })
    const path = await this.router.near(a, b, this.avoidable(known), known, await this.hops, live)
    return path && { key: 'near', stops: await this.stops(path) }
  }

  /** 2 歩先の表。持っていない記事なら null。 */
  private async twoSteps(id: number): Promise<Two | null> {
    await this.two.open()
    if (this.two.firstRow(this.two.pieceOf(id)) !== id) return null
    return (await this.two.rows([id]))(id)[0]
  }

  private parseHops(x: Uint8Array): Hops {
    const v = new Varints(x)
    const from: number[] = []
    const to: number[] = []
    const cost: number[] = []
    const G = this.g.places.length
    for (let g = 0; g < G; g++) {
      const n = v.next()
      const at = to.length
      for (let i = 0, h = 0; i < n; i++) {
        from.push(g)
        to.push((h += v.next()))
      }
      for (let i = 0; i < n; i++) cost.push(2 + this.g.jump(g, to[at + i]) + 0.35 * Math.log2(4 + v.next()))
    }
    return new Hops(from, to, cost, G)
  }

  private async stops(path: number[]): Promise<Stop[]> {
    const [briefs, outOf] = await Promise.all([this.briefs(path), this.g.out.of(path)])
    return briefs.map((b, k) => {
      const out = outOf(b.id)
      const stop: Stop = { ...b, out: out.length, links: this.g.famous(out, STOP_LINKS) }
      if (k) stop.mutual = has(out, path[k - 1])
      return stop
    })
  }
}
