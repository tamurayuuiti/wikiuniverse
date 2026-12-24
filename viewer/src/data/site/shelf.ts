// src/data/site/shelf.ts
// 棚: 行を小片にまとめて圧縮したファイル群から、要る小片だけを読む。
//
// 注意:
// - 隣り合う小片は 1 回の要求にまとめる(間が GAP 個までなら、間も一緒に読む)。
// - 読んだ小片は覚えておき、多くなったら使っていないものから捨てる。

import { Varints, firstTrue, inflate } from './codec.ts'

/** ファイルの from 以上 to 未満を読む(省略すれば全体)。 */
export type Read = (file: string, from?: number, to?: number) => Promise<Uint8Array<ArrayBuffer>>

const GAP = 1
const KEEP = 3000

/** 読み終えた行の引き方: 行番号 → [小片, 小片の中で何行目か]。 */
export type Rows<T> = (row: number) => [piece: T, at: number]

export class Shelf<T> {
  private readonly read: Read
  private readonly name: string
  private readonly files: number[]
  private readonly parse: (b: Uint8Array<ArrayBuffer>, first: number, rows: number) => T
  private readonly pieces = new Map<number, Promise<T>>()
  private opening: Promise<void> | null = null
  /** 小片の最初の行 / 先頭からの位置(どちらも最後に終端を足す)。 */
  private rowAt = new Uint32Array(1)
  private byteAt = new Float64Array(1)

  constructor(
    read: Read, name: string, files: number[],
    parse: (b: Uint8Array<ArrayBuffer>, first: number, rows: number) => T,
  ) {
    this.read = read
    this.name = name
    this.files = files
    this.parse = parse
  }

  /** 目次を読む(最初の 1 回だけ)。 */
  open(): Promise<void> {
    this.opening ??= this.read(`${this.name}.idx`).then(inflate).then(b => {
      const v = new Varints(b)
      const n = v.next()
      const sum = <A extends Uint32Array | Float64Array>(a: A): A => {
        for (let i = 0; i < n; i++) a[i + 1] = a[i] + v.next()
        return a
      }
      this.rowAt = sum(new Uint32Array(n + 1))
      this.byteAt = sum(new Float64Array(n + 1))
    }).catch((e: unknown) => {
      this.opening = null
      throw e
    })
    return this.opening
  }

  get count(): number {
    return this.rowAt.length - 1
  }

  firstRow(piece: number): number {
    return this.rowAt[piece]
  }

  pieceOf(row: number): number {
    return firstTrue(this.count, i => this.rowAt[i + 1] > row)
  }

  /** これから読むと増える通信量(読んであれば 0)。 */
  cost(piece: number): number {
    return this.pieces.has(piece) ? 0 : this.byteAt[piece + 1] - this.byteAt[piece]
  }

  /** 行を読む。open() の後で呼ぶ。 */
  async rows(rows: Iterable<number>): Promise<Rows<T>> {
    const want = new Set<number>()
    for (const r of rows) want.add(this.pieceOf(r))
    const got = await this.load([...want].sort((a, b) => a - b))
    return row => {
      const p = this.pieceOf(row)
      return [got.get(p) as T, row - this.rowAt[p]]
    }
  }

  /** 小片(昇順)を読む。 */
  async load(want: number[]): Promise<Map<number, T>> {
    let run: number[] = []
    const flush = (): void => {
      if (run.length) this.fetchRun(run[0], run[run.length - 1])
      run = []
    }
    for (const p of want) {
      const known = this.pieces.get(p)
      if (known) {
        this.pieces.delete(p) // 最近使ったものを末尾へ
        this.pieces.set(p, known)
        continue
      }
      if (run.length && (p - run[run.length - 1] > GAP || this.fileOf(p) !== this.fileOf(run[0]))) flush()
      run.push(p)
    }
    flush()
    const got = new Map(await Promise.all(want.map(async p => [p, await (this.pieces.get(p) as Promise<T>)] as const)))
    for (const p of this.pieces.keys()) {
      if (this.pieces.size <= KEEP) break
      this.pieces.delete(p)
    }
    return got
  }

  private fileOf(piece: number): number {
    let end = 0
    return this.files.findIndex(size => this.byteAt[piece] < (end += size))
  }

  private fetchRun(a: number, b: number): void {
    const file = this.fileOf(a)
    const base = this.files.slice(0, file).reduce((x, y) => x + y, 0)
    const from = this.byteAt[a]
    const body = this.read(`${this.name}.${file}.bin`, from - base, this.byteAt[b + 1] - base)
    for (let p = a; p <= b; p++) {
      if (this.pieces.has(p)) continue
      const piece = body
        .then(x => inflate(x.subarray(this.byteAt[p] - from, this.byteAt[p + 1] - from)))
        .then(x => this.parse(x, this.rowAt[p], this.rowAt[p + 1] - this.rowAt[p]))
      this.pieces.set(p, piece)
      piece.catch(() => this.pieces.delete(p)) // 通信の失敗は、次に要るときにやり直す
    }
  }
}
