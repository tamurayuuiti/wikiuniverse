// src/data/site/graph.ts
// 記事どうしのリンクと、記事ごとの表(被リンク数・銀河・交差点の印)。

import { Varints, bit, inflate } from './codec.ts'
import { Shelf } from './shelf.ts'
import type { Read } from './shelf.ts'

interface Lists {
  ptr: Uint32Array
  to: Int32Array
}

/** 行 = 記事、値 = 相手の星番号(昇順)。 */
function parseLists(b: Uint8Array, first: number, rows: number): Lists {
  const v = new Varints(b)
  const ptr = new Uint32Array(rows + 1)
  for (let i = 0; i < rows; i++) ptr[i + 1] = ptr[i] + v.next()
  const to = new Int32Array(ptr[rows])
  for (let i = 0; i < rows; i++) {
    let x = first + i
    for (let k = ptr[i]; k < ptr[i + 1]; k++) to[k] = x += k === ptr[i] ? v.signed() : v.next()
  }
  return { ptr, to }
}

export class Links {
  readonly shelf: Shelf<Lists>

  constructor(read: Read, name: 'out' | 'in', files: number[]) {
    this.shelf = new Shelf(read, name, files, parseLists)
  }

  /** nodes のリンク先(in ならリンク元)を読み、引き方を返す。 */
  async of(nodes: Iterable<number>): Promise<(id: number) => Int32Array> {
    await this.shelf.open()
    const rows = await this.shelf.rows(nodes)
    return id => {
      const [p, i] = rows(id)
      return p.to.subarray(p.ptr[i], p.ptr[i + 1])
    }
  }
}

/** 銀河の並び(universe.json から要る分だけ)。 */
export interface Place {
  start: number
  n: number
  macro: number
}

export class Graph {
  readonly n: number
  readonly out: Links
  readonly in: Links
  readonly indeg: Int32Array
  readonly galaxy: Uint16Array
  readonly places: Place[]
  private readonly read: Read
  private readonly cross: Uint8Array
  private outdegs: Promise<Int32Array> | null = null

  constructor(read: Read, files: Record<string, number[]>, places: Place[], indeg: Int32Array, cross: Uint8Array) {
    this.read = read
    this.n = indeg.length
    this.indeg = indeg
    this.cross = cross
    this.places = places
    this.out = new Links(read, 'out', files.out)
    this.in = new Links(read, 'in', files.in)
    this.galaxy = new Uint16Array(this.n)
    places.forEach((g, i) => this.galaxy.fill(i, g.start, g.start + g.n))
  }

  /** 年・一覧・識別子など、何とでも繋がる記事か。 */
  isCross(id: number): boolean {
    return bit(this.cross, id)
  }

  /** 全記事のリンク数(関連記事の計算に使うときだけ読む)。 */
  outdeg(): Promise<Int32Array> {
    this.outdegs ??= this.read('outdeg.bin').then(inflate).then(b => {
      const v = new Varints(b)
      return Int32Array.from({ length: this.n }, () => v.next())
    }).catch((e: unknown) => {
      this.outdegs = null
      throw e
    })
    return this.outdegs
  }

  /** 被リンクの多い順に並べ、交差点を除いて先頭 k 件。 */
  famous(ids: Int32Array, k: number): number[] {
    return [...ids].filter(i => !this.isCross(i)).sort((a, b) => this.indeg[b] - this.indeg[a] || a - b).slice(0, k)
  }

  /** 記事 u → v の「話題の飛び」の大きさ。 */
  step(u: number, v: number): number {
    return 2 + this.jump(this.galaxy[u], this.galaxy[v]) + 0.35 * Math.log2(4 + this.indeg[v])
  }

  jump(a: number, b: number): number {
    if (a === b) return 0
    return this.places[a].macro === this.places[b].macro ? 1.5 : 4
  }
}

export function parseIndeg(b: Uint8Array, n: number): Int32Array {
  const v = new Varints(b)
  let x = 0
  return Int32Array.from({ length: n }, () => (x += v.signed()))
}
