// src/data/site/codec.ts
// 静的サイト用データの復号(形式の契約は wu/atlas/site.py)。

export async function inflate(b: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const s = new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(s).arrayBuffer())
}

/** 可変長整数(7bit ずつ、下位から)の読み手。 */
export class Varints {
  private readonly b: Uint8Array
  at: number

  constructor(b: Uint8Array, at = 0) {
    this.b = b
    this.at = at
  }

  next(): number {
    const { b } = this
    let x = b[this.at++]
    if (x < 128) return x
    x &= 127
    for (let k = 128; ; k *= 128) {
      const c = b[this.at++]
      if (c === undefined) throw new Error('データが途中で切れています')
      if (c < 128) return x + c * k
      x += (c & 127) * k
    }
  }

  /** 符号つき(zigzag)。 */
  signed(): number {
    const x = this.next()
    return x % 2 ? -(x + 1) / 2 : x / 2
  }

  /** 前との差(符号つき)で並ぶ n 個の値。全記事ぶんを起動時に読むので、1 個ずつ next を呼ばない。 */
  deltas(n: number): Int32Array {
    const { b } = this
    const out = new Int32Array(n)
    let { at } = this
    let x = 0
    for (let i = 0; i < n; i++) {
      let z = b[at]
      if (z < 128) at++
      else {
        this.at = at
        z = this.next()
        at = this.at
      }
      out[i] = x += z % 2 ? -(z + 1) / 2 : z / 2
    }
    this.at = at
    return out
  }

  /** n 個の値を読み飛ばす。 */
  skip(n: number): void {
    while (n > 0) if (this.b[this.at++] < 128) n--
  }

  bytes(n: number): Uint8Array {
    return this.b.subarray(this.at, (this.at += n))
  }
}

export const u24 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)

/** 下位ビットから詰めた印の列。 */
export const bit = (b: Uint8Array, i: number): boolean => ((b[i >> 3] >> (i & 7)) & 1) === 1

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
export const encode = (s: string): Uint8Array => encoder.encode(s)
export const decode = (b: Uint8Array): string => decoder.decode(b)

/** バイト順の比較(書き出し側の並びと同じ。JS の文字列比較は並びが違う)。 */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return a.length - b.length
}

/** test(i) が偽から真へ変わる最初の i(無ければ n)。 */
export function firstTrue(n: number, test: (i: number) => boolean): number {
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (test(mid)) hi = mid
    else lo = mid + 1
  }
  return lo
}

// ---- 題名のハッシュ(blake2b、8 バイト。wu/sqlparse.py の h64 と同じ値)---------

const IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
]
// 語の並べ替え(RFC 7693)。1 桁が 1 語の番号(16 進)。
const SIGMA = [
  '0123456789abcdef', 'ea489fd61c02b753', 'b8c052fdae367194', '7931dcbe265a40f8',
  '905724afe1bc683d', '2c6a0b834d75fe19', 'c51fed4a0763928b', 'db7ec13950f4862a',
  '6fe9b308c2d714a5', 'a2847615fb9e3cd0',
].map(r => [...r].map(c => parseInt(c, 16)))
const MIX = [
  [0, 4, 8, 12], [1, 5, 9, 13], [2, 6, 10, 14], [3, 7, 11, 15],
  [0, 5, 10, 15], [1, 6, 11, 12], [2, 7, 8, 13], [3, 4, 9, 14],
]
const u64 = (x: bigint): bigint => BigInt.asUintN(64, x)
const turn = (x: bigint, k: bigint): bigint => u64((x >> k) | (x << (64n - k)))

/** 先頭が上位の 64bit 値。0 は 1 に読み替える。 */
export function hash64(text: Uint8Array): bigint {
  const h = [...IV]
  h[0] ^= 0x01010008n
  const blocks = Math.max(1, Math.ceil(text.length / 128))
  for (let k = 0; k < blocks; k++) {
    const last = k === blocks - 1
    const chunk = new Uint8Array(128)
    chunk.set(text.subarray(k * 128, k * 128 + 128))
    const m = new BigUint64Array(chunk.buffer) // 対象の環境はすべて little-endian
    const v = [...h, ...IV]
    v[12] ^= BigInt(last ? text.length : (k + 1) * 128)
    if (last) v[14] = u64(~v[14])
    for (let r = 0; r < 12; r++) {
      const s = SIGMA[r % 10]
      MIX.forEach(([a, b, c, d], i) => {
        v[a] = u64(v[a] + v[b] + m[s[2 * i]])
        v[d] = turn(v[d] ^ v[a], 32n)
        v[c] = u64(v[c] + v[d])
        v[b] = turn(v[b] ^ v[c], 24n)
        v[a] = u64(v[a] + v[b] + m[s[2 * i + 1]])
        v[d] = turn(v[d] ^ v[a], 16n)
        v[c] = u64(v[c] + v[d])
        v[b] = turn(v[b] ^ v[c], 63n)
      })
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
  }
  let x = 0n
  for (let i = 0n; i < 8n; i++) x = (x << 8n) | ((h[0] >> (8n * i)) & 255n)
  return x === 0n ? 1n : x
}
