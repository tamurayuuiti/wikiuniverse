// src/data/site/shelf.ts
// 大きな表をファイル群に分けて置き、要る小片だけを読む。
//
// - Shelf  行を小片にまとめて圧縮したもの(名前・関連記事など)
// - Blocks 圧縮しない行を続けて、固定長に切ったもの(リンク)。短い行を散らばって
//   大量に読む使い方で、使わない分の読み込みを最小にする
//
// 注意:
// - 隣り合う小片は 1 回の要求にまとめる(間が gap 個までなら、間も一緒に読む)。
// - 読んだ小片は覚えておき、多くなったら使っていないものから捨てる。

import { Varints, firstTrue, inflate } from './codec.ts'

/** ファイルの from 以上 to 未満を読む(省略すれば全体)。 */
export type Read = (file: string, from?: number, to?: number) => Promise<Uint8Array<ArrayBuffer>>

/** 読み終えた行の引き方: 行番号 → [小片, 小片の中で何行目か]。 */
export type Rows<T> = (row: number) => [piece: T, at: number]

interface Layout<T> {
  /** 小片 p の始まり(全ファイルを続けて数えた位置)。 */
  at: (p: number) => number
  /** 間がこの数までの小片は、間も含めて 1 回で読む。 */
  gap: number
  /** 覚えておく小片の数。 */
  keep: number
  make: (b: Uint8Array<ArrayBuffer>, p: number) => T | Promise<T>
}

/** 番号つきの小片の読み込みと記憶。 */
class Pieces<T> {
  private readonly read: Read
  private readonly name: string
  private readonly files: number[]
  private readonly layout: Layout<T>
  private readonly known = new Map<number, Promise<T>>()

  constructor(read: Read, name: string, files: number[], layout: Layout<T>) {
    this.read = read
    this.name = name
    this.files = files
    this.layout = layout
  }

  has(p: number): boolean {
    return this.known.has(p)
  }

  /** 小片(昇順)を読む。 */
  async load(want: number[]): Promise<Map<number, T>> {
    const { known } = this
    const { gap, keep } = this.layout
    let run: number[] = []
    const flush = (): void => {
      if (run.length) this.fetchRun(run[0], run[run.length - 1])
      run = []
    }
    for (const p of want) {
      const old = known.get(p)
      if (old) {
        known.delete(p) // 最近使ったものを末尾へ
        known.set(p, old)
        continue
      }
      if (run.length && (p - run[run.length - 1] > gap || this.fileOf(p) !== this.fileOf(run[0]))) flush()
      run.push(p)
    }
    flush()
    const got = new Map(await Promise.all(want.map(async p => [p, await (known.get(p) as Promise<T>)] as const)))
    for (const p of known.keys()) {
      if (known.size <= keep) break
      known.delete(p)
    }
    return got
  }

  private fileOf(p: number): number {
    const at = this.layout.at(p)
    let end = 0
    return this.files.findIndex(size => at < (end += size))
  }

  private fetchRun(a: number, b: number): void {
    const { at, make } = this.layout
    const file = this.fileOf(a)
    const base = this.files.slice(0, file).reduce((x, y) => x + y, 0)
    const from = at(a)
    const body = this.read(`${this.name}.${file}.bin`, from - base, at(b + 1) - base)
    for (let p = a; p <= b; p++) {
      if (this.known.has(p)) continue
      const piece = body.then(x => make(x.subarray(at(p) - from, at(p + 1) - from), p))
      this.known.set(p, piece)
      piece.catch(() => this.known.delete(p)) // 通信の失敗は、次に要るときにやり直す
    }
  }
}

/** 目次を 1 度だけ読む(失敗したら、次に要るときにやり直す)。 */
function once(work: () => Promise<void>): () => Promise<void> {
  let doing: Promise<void> | null = null
  return () => (doing ??= work().catch((e: unknown) => {
    doing = null
    throw e
  }))
}

/** 目次の n 個の値を足し上げた列。 */
function sums<A extends Uint32Array | Float64Array>(v: Varints, a: A): A {
  for (let i = 1; i < a.length; i++) a[i] = a[i - 1] + v.next()
  return a
}

export class Shelf<T> {
  /** 目次を読む(最初の 1 回だけ)。 */
  readonly open: () => Promise<void>
  private readonly pieces: Pieces<T>
  /** 小片の最初の行 / 先頭からの位置(どちらも最後に終端を足す)。 */
  private rowAt = new Uint32Array(1)
  private byteAt = new Float64Array(1)

  constructor(
    read: Read, name: string, files: number[],
    parse: (b: Uint8Array<ArrayBuffer>, first: number, rows: number) => T,
  ) {
    this.pieces = new Pieces(read, name, files, {
      at: p => this.byteAt[p],
      gap: 1,
      keep: 3000,
      make: async (b, p) => parse(await inflate(b), this.rowAt[p], this.rowAt[p + 1] - this.rowAt[p]),
    })
    this.open = once(async () => {
      const v = new Varints(await inflate(await read(`${name}.idx`)))
      const n = v.next()
      this.rowAt = sums(v, new Uint32Array(n + 1))
      this.byteAt = sums(v, new Float64Array(n + 1))
    })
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
  load(want: number[]): Promise<Map<number, T>> {
    return this.pieces.load(want)
  }
}

/**
 * 離れた所を読む要求 1 回を、ブロック何個分の通信とみなすか。間がこれより狭ければまとめて読む。
 * 大きくすると要求が減り、読む量が増える(2 → 8 で、話題をつたう道の要求は約 4 割減り、量は約 4 割増える)。
 */
const ASK = 8

/** 固定長のブロックに切った行。行の先頭の値は、続く値の個数(どちらも varint)。 */
export class Blocks {
  /** 目次を読む(最初の 1 回だけ)。 */
  readonly open: () => Promise<void>
  private readonly size: number
  private readonly pieces: Pieces<Uint8Array>
  /** ブロックの中で始まる最初の行(最後に終端を足す)。 */
  private rowAt = new Uint32Array(1)

  constructor(read: Read, name: string, files: number[], size: number) {
    this.size = size
    this.pieces = new Pieces(read, name, files, {
      at: p => p * size,
      gap: ASK,
      keep: 16_000,
      make: b => b,
    })
    this.open = once(async () => {
      const v = new Varints(await inflate(await read(`${name}.idx`)))
      this.rowAt = sums(v, new Uint32Array(v.next() + 1))
    })
  }

  /** 行の始まるブロックと、終わりうる最後のブロック。 */
  private span(row: number): [number, number] {
    const n = this.rowAt.length - 1
    const a = firstTrue(n, i => this.rowAt[i + 1] > row)
    if (this.rowAt[a + 1] > row + 1) return [a, a]
    return [a, Math.min(n - 1, firstTrue(n, i => this.rowAt[i + 1] > row + 1))]
  }

  /** 読む行を足していったときの手間(要求 1 回 = ASK、ブロック 1 個 = 1)の合計を返す係。 */
  tally(): (row: number) => number {
    const seen = new Set<number>()
    let sum = 0
    const near = (p: number, step: number): number => {
      for (let d = 1; d <= ASK; d++) if (seen.has(p + d * step)) return d
      return Infinity
    }
    return row => {
      const [a, b] = this.span(row)
      for (let p = a; p <= b; p++) {
        if (seen.has(p) || this.pieces.has(p)) continue
        const l = near(p, -1)
        const r = near(p, 1)
        if (l + r === Infinity) sum += Math.min(l, r, ASK + 1) // 片側の要求に足すか、新しく頼む
        else if (l + r > ASK) sum += l + r - 1 - ASK // 両側の要求が 1 回にまとまる
        seen.add(p)
      }
      return sum
    }
  }

  /** 行を読み、行番号 → 値の始まり(個数の所)の引き方を返す。open() の後で呼ぶ。 */
  async rows(rows: Iterable<number>): Promise<(row: number) => Varints> {
    const want = new Set<number>()
    for (const r of rows) {
      const [a, b] = this.span(r)
      for (let p = a; p <= b; p++) want.add(p)
    }
    const got = await this.pieces.load([...want].sort((a, b) => a - b))
    return row => {
      const [a, b] = this.span(row)
      const first = got.get(a) as Uint8Array
      let body = first.subarray(2)
      if (b > a) { // またがる行は、つないでから読む
        body = new Uint8Array((b - a + 1) * (this.size - 2))
        for (let p = a; p <= b; p++) body.set((got.get(p) as Uint8Array).subarray(2), (p - a) * (this.size - 2))
      }
      const v = new Varints(body, first[0] | (first[1] << 8))
      for (let r = this.rowAt[a]; r < row; r++) v.skip(v.next())
      return v
    }
  }
}
