// src/data/site/library.ts
// 静的サイトでの問い合わせの窓口: サーバの API と同じ答えを、小片から組み立てる。
//
// 注意:
// - 通信(Read)は外から渡す。ブラウザでは worker.ts、照合では tests/site.check.ts。
// - 関連記事は、点数・理由・つながりまで書き出しのときに決めてある(rel の棚)。記事を
//   開くのに読むのは、その記事のリンクと関連記事の行、次に題名の 2 往復だけ。

import type { Article, Brief, Option, Related, SearchHit, Stop } from '../api.ts'
import { Varints, bit, inflate } from './codec.ts'
import { Graph } from './graph.ts'
import type { Place } from './graph.ts'
import { Names } from './names.ts'
import type { Found } from './names.ts'
import { Hops, Router } from './route.ts'
import type { Rule, Two } from './route.ts'
import { Shelf } from './shelf.ts'
import type { Read } from './shelf.ts'

/** 読めるデータの形式の版(wu/atlas/site.py の FORMAT と揃える)。 */
export const FORMAT = 5

export interface Head {
  format: number
  version: string
  /** 元にしたダンプの日付(YYYY-MM-DD。分からなければ無い)。 */
  dump_date?: string
  /** 席を最初に読む星の数(明るい順)。 */
  first: number
  /** リンクのブロックの大きさ。 */
  block: number
  /** 解いてある航路の、まとまりの数。 */
  trips: number
  shelves: Record<string, number[]>
}

const LINKS = 150
const STOP_LINKS = 60
const ALTERNATIVES = 2
const QUIET_CAPS = [150, 600, 5000]
const TWO_STEP = 3
const TWO_LEVELS = 4

/** つながりの印(自分からのリンク = 1、相手からのリンク = 2)。 */
const LINK: Related['link'][] = ['none', 'out', 'in', 'both']

/** 関連記事 1 件(題名を付ける前)。why は理由として見せる共通点。 */
interface Kin {
  j: number
  score: number
  link: Related['link']
  why: number[]
}

type Picks = [id: number, title: string, galaxy: number][]

/**
 * 解いてある航路のひとまとまり: 駅になる記事と、航路ごとの道。path は記事の何番目か、mutual は駅ごとの印、
 * quotes は最短の道だけに付く、区間ごとの一文(見つからなければ 0)。
 */
interface Trips {
  stops: [id: number, title: string, out: number][]
  trips: [key: string, path: number[], mutual: number, quotes?: (0 | [before: string, word: string, after: string, section: string])[]][][]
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
  private readonly pieces: number
  /** 次に見せる、解いてある航路。 */
  private trips: Promise<Option[][]> | null = null

  constructor(read: Read, head: Head, places: Place[], indeg: Int32Array, cross: Uint8Array) {
    this.read = read
    this.pieces = head.trips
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

  /** 銀河の中の番号(有名な順)が from 以上 to 未満の題名。 */
  async titles(galaxy: number, from = 0, to = Infinity): Promise<{ from: number; names: string[] }> {
    const { start, n } = this.g.places[galaxy]
    const ids = Array.from({ length: Math.max(0, Math.min(n, to) - from) }, (_, i) => start + from + i)
    const title = await this.names.titles(ids)
    return { from, names: ids.map(title) }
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
  async picks(n: number): Promise<Brief[]> {
    this.pool ??= this.read('picks.json').then(b => JSON.parse(new TextDecoder().decode(b)) as Picks)
      .catch((e: unknown) => {
        this.pool = null
        throw e
      })
    const all = await this.pool
    const chosen = new Set<number>()
    while (chosen.size < Math.min(n, all.length)) chosen.add(Math.floor(Math.random() * all.length))
    return [...chosen].map(i => ({ id: all[i][0], title: all[i][1], galaxy: all[i][2] }))
  }

  /** 書き出しのときに解いてある航路をひとつ(すべての道。駅から出ているリンクは含まない)。 */
  async trip(): Promise<Option[]> {
    for (;;) {
      const some = await (this.trips ??= this.readTrips())
      const one = some.pop()
      if (!some.length) this.trips = this.readTrips() // 使い切ったら、次に頼まれる前に読む
      if (one) return one
    }
  }

  private readTrips(): Promise<Option[][]> {
    const work = this.read(`trips.${Math.floor(Math.random() * this.pieces)}.bin`).then(inflate).then(b => {
      const { stops, trips } = JSON.parse(new TextDecoder().decode(b)) as Trips
      return trips.map(options => options.map(([key, path, mutual, quotes]): Option => ({
        key,
        stops: path.map((i, k) => {
          const [id, title, out] = stops[i]
          const stop: Stop = { id, title, galaxy: this.g.galaxy[id], out }
          if (k) stop.mutual = ((mutual >> k) & 1) === 1
          const q = k && quotes?.[k - 1]
          if (q) stop.quote = { before: q[0], word: q[1], after: q[2], section: q[3] }
          return stop
        }),
      })))
    })
    work.catch(() => (this.trips = null))
    return work
  }

  // ---- 先読み ----------------------------------------------------------------

  /** 記事と航路で必ず使う目次と、おまかせの航路(ひとまとまり約 4 KB)。 */
  async warm(): Promise<void> {
    await Promise.all([this.g.out.open(), this.g.in.open(), this.rel.open(), this.names.open(), this.two.open(), this.trips ??= this.readTrips()])
  }

  /** 検索の目次。 */
  openSearch(): Promise<void> {
    return this.names.openSearch()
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
    const [out, row] = await Promise.all([g.out.of([id]).then(f => f(id)), this.relRow(id)])
    live()
    const { mutual, found, web } = this.parseRel(id, out, row)
    const title = await this.names.titles([id, ...found.flatMap(f => [f.j, ...f.why])])
    return {
      id, title: title(id), galaxy: g.galaxy[id],
      out: out.length, in: g.indeg[id], mutual,
      related: found.map(f => ({
        id: f.j, title: title(f.j), galaxy: g.galaxy[f.j], score: f.score, link: f.link, shared: f.why.map(title),
      })),
      web,
      links: g.famous(out, LINKS),
    }
  }

  /** 関連記事の行(小片 = 各行の長さ、続けて行)。 */
  private async relRow(id: number): Promise<Uint8Array> {
    await this.rel.open()
    const [{ b, rows }, at] = (await this.rel.rows([id]))(id)
    const v = new Varints(b)
    let from = 0
    let size = 0
    for (let r = 0; r < rows; r++) {
      const n = v.next()
      if (r < at) from += n
      else if (r === at) size = n
    }
    return b.subarray(v.at + from, v.at + from + size)
  }

  /** 行の中身(形は wu/atlas/kin.py の encode)。 */
  private parseRel(id: number, out: Int32Array, row: Uint8Array): { mutual: number; found: Kin[]; web: [number, number][] } {
    const v = new Varints(row)
    const seen: number[] = []
    // 記事: 出てきた順の番号 / リンク先の何番目か / 番号の差
    const name = (): number => {
      const x = v.next()
      const k = Math.floor(x / 4)
      if (x % 4 === 0) return seen[k]
      const j = x % 4 === 1 ? out[k] : id + (k % 2 ? -(k + 1) / 2 : k / 2)
      seen.push(j)
      return j
    }
    const mutual = v.next()
    const found: Kin[] = []
    for (let n = v.next(), score = 1000; n > 0; n--) {
      const x = v.next()
      score -= x >> 4
      const j = name()
      found.push({ j, score: score / 1000, link: LINK[(x >> 2) & 3], why: Array.from({ length: x & 3 }, name) })
    }
    const marks = row.subarray(v.at)
    const web: [number, number][] = []
    for (let a = 0, at = 0; a < found.length; a++) {
      for (let b = a + 1; b < found.length; b++, at++) if (bit(marks, at)) web.push([a, b])
    }
    return { mutual, found, web }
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

  /** 道の駅(題名・リンクの数・名の知れた行き先つき)。 */
  async stops(path: number[]): Promise<Stop[]> {
    const [briefs, outOf] = await Promise.all([this.briefs(path), this.g.out.of(path)])
    return briefs.map((b, k) => {
      const out = outOf(b.id)
      const stop: Stop = { ...b, out: out.length, links: this.g.famous(out, STOP_LINKS) }
      if (k) stop.mutual = has(out, path[k - 1])
      return stop
    })
  }
}
