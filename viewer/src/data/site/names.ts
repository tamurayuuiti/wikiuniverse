// src/data/site/names.ts
// 名前から記事をさがす: 検索(部分一致・前方一致・別名)と、題名そのものの照合。
//
// 考え方(並び順は wu/atlas/query.py の search と同じ):
// - 点数 = log10(1 + 被リンク数) − 1.2 log10(名前の長さ / 入力の長さ)。前方一致は +2、
//   完全一致はさらに +6。
// - 前方一致と完全一致は、名前順の棚の続いた範囲になる。範囲の内側は小片ごとの上位
//   (abc.top)だけを見れば足りるので、読むのは両端の小片だけで済む。
// - 残り(途中に含む名前)は有名な順の棚を頭から読み、まだ見ていない記事の点数が
//   どう転んでも表示する分に届かなくなったら止める。2 文字の組の索引で、入力を
//   含みえない小片は飛ばす。

import { Varints, compareBytes, decode, encode, firstTrue, hash64, inflate, u24 } from './codec.ts'
import type { Graph } from './graph.ts'
import { Shelf } from './shelf.ts'
import type { Read, Rows } from './shelf.ts'

const ALIAS_BITS = 12n
const TOP = 9 // abc.top が小片ごとに持つ件数
const TOGETHER = 4 // 有名な順の棚を、最初に何小片まとめて読むか

/** 検索用の正規化(wu/atlas/naming.py の normalize と同じ)。 */
export function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s_]+/g, '')
}

export const display = (raw: string): string => raw.replace(/_/g, ' ')

interface Sorted {
  ids: number[]
  names: Uint8Array[]
}

interface Heads {
  first: Uint8Array[]
  /** 小片ごとの上位: [星番号, 名前の長さ] の並び。 */
  best: [number, number][][]
}

/** 検索の答え。via = 別名で見つかった。 */
export interface Found {
  id: number
  via: boolean
}

interface Hit {
  id: number
  score: number
}

const split = (b: Uint8Array): Uint8Array[] => {
  const out: Uint8Array[] = []
  for (let i = 0; ;) {
    const j = b.indexOf(10, i)
    if (j < 0) return [...out, b.subarray(i)]
    out.push(b.subarray(i, j))
    i = j + 1
  }
}

export class Names {
  private readonly g: Graph
  private readonly read: Read
  private readonly name: Shelf<string[]>
  private readonly pop: Shelf<string>
  private readonly gram: Shelf<Map<string, Uint32Array>>
  private readonly abc: Shelf<Sorted>
  private readonly alias: Shelf<Uint8Array>
  private heads: Promise<Heads> | null = null
  private keys: Promise<Uint8Array[]> | null = null
  private ranks: Uint32Array | null = null

  constructor(g: Graph, read: Read, files: Record<string, number[]>) {
    this.g = g
    this.read = read
    this.name = new Shelf(read, 'name', files.name, b => decode(b).split('\n'))
    this.pop = new Shelf(read, 'pop', files.pop, decode)
    this.gram = new Shelf(read, 'gram', files.gram, (b, _first, rows) => this.parseGrams(b, rows))
    this.abc = new Shelf(read, 'abc', files.abc, (b, _first, rows) => ({
      ids: Array.from({ length: rows }, (_, i) => u24(b, i * 3)),
      names: split(b.subarray(rows * 3)),
    }))
    this.alias = new Shelf(read, 'alias', files.alias, b => b)
  }

  // ---- 記事名 ----------------------------------------------------------------

  async open(): Promise<void> {
    await Promise.all([this.name.open(), this.alias.open()])
  }

  /** 星番号 → 題名(保存されたままの形)。 */
  async raw(ids: Iterable<number>): Promise<(id: number) => string> {
    await this.name.open()
    const rows: Rows<string[]> = await this.name.rows(ids)
    return id => {
      const [p, i] = rows(id)
      return p[i]
    }
  }

  async titles(ids: Iterable<number>): Promise<(id: number) => string> {
    const raw = await this.raw(ids)
    return id => display(raw(id))
  }

  // ---- 別名(題名そのものを含む)---------------------------------------------

  /** 題名か別名との完全一致。 */
  async lookup(q: string): Promise<number | null> {
    const t = q.trim().replace(/[ _]+/g, '_')
    const [head = ''] = t
    const forms = [...new Set([t, head.toUpperCase() + t.slice(head.length), t.toUpperCase()])]
    const hashes = forms.map(f => hash64(encode(f)))
    const bucket = (h: bigint): number => Number(h >> (64n - ALIAS_BITS))
    await this.alias.open()
    const got = await this.alias.load([...new Set(hashes.map(bucket))].sort((a, b) => a - b))
    for (const h of hashes) {
      const b = got.get(bucket(h)) as Uint8Array
      const n = b.length / 7
      const low = Number((h >> (32n - ALIAS_BITS)) & 0xffffffffn)
      const at = (i: number): number => u24(b, i * 4) + b[i * 4 + 3] * 0x1000000
      const i = firstTrue(n, k => at(k) >= low)
      if (i < n && at(i) === low) return u24(b, n * 4 + i * 3)
    }
    return null
  }

  // ---- 検索 ------------------------------------------------------------------

  /** さがす言葉によらず要る目次(計約 0.4 MB)を読み、有名な順の並びを作っておく。 */
  async openSearch(): Promise<void> {
    await Promise.all([this.open(), this.openHeads(), this.abc.open(), this.gram.open(), this.pop.open()])
    this.byFame()
  }

  private openHeads(): Promise<Heads> {
    return this.heads ??= this.read('abc.top').then(inflate).then(b => {
      const v = new Varints(b)
      const h: Heads = { first: [], best: [] }
      while (v.at < b.length) {
        h.first.push(v.bytes(v.next()))
        h.best.push(Array.from({ length: v.next() }, () => [v.next(), v.next()]))
      }
      return h
    }).catch((e: unknown) => {
      this.heads = null
      throw e
    })
  }

  /**
   * 点数の高い順の星番号。別名と完全一致する記事は先頭に置く。
   * 珍しい言葉は途中の一致を探し終えるまで長いので、別名と前方一致の分を先に early へ渡す。
   */
  async search(q: string, limit: number, live: () => void, early: (f: Found[]) => void = () => {}): Promise<Found[]> {
    const key = [...normalize(q)].slice(0, 80).join('')
    if (!key) return []
    const named = this.lookup(q).then(async id =>
      (id === null ? [] : [{ id, via: normalize((await this.raw([id]))(id)) !== key }]))
    const list = async (hits: Hit[]): Promise<Found[]> => {
      const head = await named
      const rest = hits.filter(h => h.id !== head[0]?.id).map(h => ({ id: h.id, via: false }))
      return [...head, ...rest].slice(0, limit)
    }
    return list(await this.rank(key, limit + 1, live, async h => early(await list(h))))
  }

  private async rank(key: string, k: number, live: () => void, early: (h: Hit[]) => Promise<void>): Promise<Hit[]> {
    const bytes = encode(key)
    const score = (id: number, size: number): number =>
      Math.log10(1 + this.g.indeg[id]) - 1.2 * Math.log10(size / bytes.length)
    const hits = new Map<number, number>()
    const top = (): Hit[] => [...hits].map(([id, s]) => ({ id, score: s }))
      .sort((a, b) => b.score - a.score || a.id - b.id).slice(0, k)
    await this.prefixed(bytes, k, (id, size) => hits.set(id, score(id, size) + (size === bytes.length ? 8 : 2)))
    // 1 文字の部分一致は候補が多すぎて役に立たないため、前方一致だけにする。
    if ([...key].length < 2) return top()
    await early(top())

    const pieces = await this.holding(key)
    const ranks = this.byFame()
    // たいていは最初の数小片で決まる。決まらない珍しい言葉ほど、まとめて読む数を増やす。
    for (let i = 0, size = TOGETHER; i < pieces.length; i += size, size = Math.min(size * 2, 64)) {
      live()
      const best = top()
      const part = pieces.slice(i, i + size).filter(p =>
        best.length < k || best[k - 1].score < Math.log10(1 + this.g.indeg[ranks[this.pop.firstRow(p)]]))
      if (!part.length) break
      for (const [p, text] of await this.pop.load(part)) {
        this.scan(text, key, (row, size) => {
          const id = ranks[this.pop.firstRow(p) + row]
          if (!hits.has(id)) hits.set(id, score(id, size))
        })
      }
    }
    return top()
  }

  /** 途中に key を含む名前(前方一致は別に数えるので除く)を拾う。 */
  private scan(text: string, key: string, found: (row: number, size: number) => void): void {
    let row = 0
    let from = 0
    for (let at = text.indexOf(key); at >= 0;) {
      for (let j = text.indexOf('\n', from); j >= 0 && j < at; j = text.indexOf('\n', from)) {
        row++
        from = j + 1
      }
      const end = text.indexOf('\n', at)
      const stop = end < 0 ? text.length : end
      if (!text.startsWith(key, from)) found(row, encode(text.slice(from, stop)).length)
      at = text.indexOf(key, stop)
    }
  }

  /** key で始まる名前のうち、点数の上位 k 件を必ず含む候補を渡す。 */
  private async prefixed(key: Uint8Array, k: number, found: (id: number, size: number) => void): Promise<void> {
    const [h] = await Promise.all([this.openHeads(), this.abc.open()])
    if (k > TOP) throw new Error(`検索で求められるのは ${TOP} 件までです`)
    const n = h.first.length
    const starts = (t: Uint8Array): boolean => t.length >= key.length && compareBytes(t.subarray(0, key.length), key) === 0
    const past = (t: Uint8Array): boolean => compareBytes(t, key) > 0 && !starts(t)
    // key 以上の名前は、先頭が key 以上になる小片の 1 つ前から始まりうる。
    const a = Math.max(0, firstTrue(n, i => compareBytes(h.first[i], key) >= 0) - 1)
    const b = firstTrue(n, i => past(h.first[i])) - 1
    if (b < a) return
    // 完全に一致する名前は範囲の先頭に並ぶ。小片をまたいで続いていれば、その分も読む。
    const same = firstTrue(n, i => compareBytes(h.first[i], key) > 0) - 1
    const edge = new Set([b])
    for (let i = a; i <= Math.min(b, Math.max(a, same)); i++) edge.add(i)
    for (const p of (await this.abc.load([...edge].sort((x, y) => x - y))).values()) {
      p.names.forEach((t, i) => {
        if (starts(t)) found(p.ids[i], t.length)
      })
    }
    for (let i = a; i <= b; i++) if (!edge.has(i)) for (const [id, size] of h.best[i]) found(id, size)
  }

  /** key の 2 文字の組をすべて含む、有名な順の小片(昇順)。 */
  private async holding(key: string): Promise<number[]> {
    this.keys ??= this.read('gram.key').then(inflate).then(split).catch((e: unknown) => {
      this.keys = null
      throw e
    })
    const [keys] = await Promise.all([this.keys, this.gram.open(), this.pop.open()])
    const c = [...key]
    const grams = [...new Set(c.slice(1).map((x, i) => c[i] + x))]
    const where = grams.map(x => {
      const b = encode(x)
      return firstTrue(keys.length, i => compareBytes(keys[i], b) > 0) - 1
    })
    if (where.some(p => p < 0)) return []
    const got = await this.gram.load([...new Set(where)].sort((a, b) => a - b))
    const lists = grams.map((x, i) => (got.get(where[i]) as Map<string, Uint32Array>).get(x))
    if (lists.some(l => !l)) return []
    const sorted = (lists as Uint32Array[]).sort((a, b) => a.length - b.length)
    return sorted.slice(1).reduce((left, l) => {
      const has = new Set(l)
      return left.filter(p => has.has(p))
    }, [...sorted[0]])
  }

  private parseGrams(b: Uint8Array, rows: number): Map<string, Uint32Array> {
    const v = new Varints(b)
    const words = decode(v.bytes(v.next())).split('\n')
    const width = (this.pop.count + 7) >> 3
    const out = new Map<string, Uint32Array>()
    for (let r = 0; r < rows; r++) {
      const list = new Uint32Array(v.next())
      if (list.length < width) {
        let x = 0
        for (let i = 0; i < list.length; i++) list[i] = x += v.next()
      } else {
        const has = v.bytes(width)
        let i = 0
        for (let p = 0; p < width * 8; p++) if ((has[p >> 3] >> (p & 7)) & 1) list[i++] = p
      }
      out.set(words[r], list)
    }
    return out
  }

  /** 有名な順 → 星番号(同数なら番号順)。書き出し側と同じ並びを作り直す。 */
  private byFame(): Uint32Array {
    if (!this.ranks) {
      const { indeg, n } = this.g
      // 被リンク数の大きい順・番号の小さい順を、1 つの数にして並べる。
      const key = new Float64Array(n)
      for (let i = 0; i < n; i++) key[i] = (0x7fffffff - indeg[i]) * n + i
      key.sort()
      this.ranks = Uint32Array.from(key, x => x % n)
    }
    return this.ranks
  }
}
