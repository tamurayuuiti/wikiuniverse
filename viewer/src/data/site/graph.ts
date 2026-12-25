// src/data/site/graph.ts
// 記事どうしのリンクと、記事ごとの表(被リンク数・銀河・交差点の印)。

import { Varints, bit } from './codec.ts'
import { Blocks } from './shelf.ts'
import type { Read } from './shelf.ts'

/** 行 = 記事、値 = 相手の星番号(昇順。先頭は自分の番号との差)。 */
export class Links {
  private readonly blocks: Blocks

  constructor(read: Read, name: 'out' | 'in', files: number[], block: number) {
    this.blocks = new Blocks(read, name, files, block)
  }

  open(): Promise<void> {
    return this.blocks.open()
  }

  /** 読む記事を足していったときの手間の合計を返す係(単位は shelf.ts の Blocks.tally)。 */
  tally(): (id: number) => number {
    return this.blocks.tally()
  }

  /** nodes のリンク先(in ならリンク元)を読み、引き方を返す。 */
  async of(nodes: Iterable<number>): Promise<(id: number) => Int32Array> {
    await this.open()
    const rows = await this.blocks.rows(nodes)
    const known = new Map<number, Int32Array>()
    return id => {
      let to = known.get(id)
      if (!to) {
        const v = rows(id)
        to = new Int32Array(v.next())
        for (let k = 0, x = id; k < to.length; k++) to[k] = x += k ? v.next() : v.signed()
        known.set(id, to)
      }
      return to
    }
  }
}

/** 銀河の並び(universe.json から要る分だけ)。 */
export interface Place {
  start: number
  n: number
  macro: number
}

/** 話題をつたう道の一歩の費用: どの一歩にもかかる分 / 同じ銀河団の別の銀河へ / 別の銀河団へ。 */
export const STEP = 2
export const HOP_NEAR = 1.5
export const HOP_FAR = 4

export class Graph {
  readonly n: number
  readonly out: Links
  readonly in: Links
  readonly indeg: Int32Array
  readonly galaxy: Uint16Array
  readonly places: Place[]
  private readonly cross: Uint8Array

  constructor(read: Read, files: Record<string, number[]>, block: number, places: Place[], indeg: Int32Array, cross: Uint8Array) {
    this.n = indeg.length
    this.indeg = indeg
    this.cross = cross
    this.places = places
    this.out = new Links(read, 'out', files.out, block)
    this.in = new Links(read, 'in', files.in, block)
    this.galaxy = new Uint16Array(this.n)
    places.forEach((g, i) => this.galaxy.fill(i, g.start, g.start + g.n))
  }

  /** 年・一覧・識別子など、何とでも繋がる記事か。 */
  isCross(id: number): boolean {
    return bit(this.cross, id)
  }

  /** 被リンクの多い順に並べ、交差点を除いて先頭 k 件。 */
  famous(ids: Int32Array, k: number): number[] {
    return [...ids].filter(i => !this.isCross(i)).sort((a, b) => this.indeg[b] - this.indeg[a] || a - b).slice(0, k)
  }

  /** 記事 u → v の「話題の飛び」の大きさ。 */
  step(u: number, v: number): number {
    return STEP + this.jump(this.galaxy[u], this.galaxy[v]) + this.fame(v)
  }

  /** 記事 v に着く一歩に加わる、有名さの分。 */
  fame(v: number): number {
    return 0.35 * Math.log2(4 + this.indeg[v])
  }

  private jump(a: number, b: number): number {
    if (a === b) return 0
    return this.places[a].macro === this.places[b].macro ? HOP_NEAR : HOP_FAR
  }
}

export const parseIndeg = (b: Uint8Array, n: number): Int32Array => new Varints(b).deltas(n)
