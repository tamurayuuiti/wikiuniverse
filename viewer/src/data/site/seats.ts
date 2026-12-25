// src/data/site/seats.ts
// 星の「席」の位置を、銀河の番号・記事数・小さな濃淡の表だけから計算する。
//
// 注意:
// - 式は wu/atlas/seats.py と shape.py の写し(説明もそちら)。片方を変えるときは両方を直す。
//   一致は tests/site.check.ts が確かめる。
// - 席の番号は中心に近い順。どの記事がどの席かは別に届く(client.ts)。

const DISK_MIN = 300
const BANDS = 8
const TURNS = 24
const SHELLS = 4
const TIERS = 3
const SIDES = 8
const BLOB_MIN = 40
const SHELL_MIN = 100

/** 銀河ひとつの形。table は 帯 × 升目 の濃淡(0..15)。 */
export interface Form {
  gid: number
  n: number
  disk: boolean
  /** 円盤の基底(行 = 第 1 軸、第 2 軸、法線)。 */
  frame: number[] | null
  table: Uint8Array | null
}

/** n 個の席の番号を表す桁数。 */
export const seatBits = (n: number): number => (n > 1 ? 32 - Math.clz32(n - 1) : 0)

function frameOf(q: Int16Array): number[] {
  const l = Math.hypot(...q)
  const [w, x, y, z] = [...q].map(v => v / l)
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y),
    2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x),
    2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y),
  ]
}

/** forms.bin(wu/atlas/seats.py の encode_forms)を読む。 */
export function readForms(b: Uint8Array, galaxies: { n: number; kind: string }[]): Form[] {
  const turned = galaxies.filter(g => g.n >= DISK_MIN).length
  const quats = new Int16Array(b.slice(0, turned * 8).buffer)
  let at = turned * 8
  let q = 0
  return galaxies.map(({ n, kind }, gid) => {
    const disk = n >= DISK_MIN && kind !== 'medium'
    const frame = n >= DISK_MIN ? frameOf(quats.subarray(q, q += 4)) : null
    let table: Uint8Array | null = null
    if (n >= BLOB_MIN) {
      table = new Uint8Array(disk ? BANDS * TURNS : (n >= SHELL_MIN ? SHELLS : 1) * TIERS * SIDES)
      for (let i = 0; i < table.length; i += 2, at++) {
        table[i] = b[at] & 15
        table[i + 1] = b[at] >> 4
      }
    }
    return { gid, n, disk, frame, table }
  })
}

function mix(v: number): number {
  let x = v
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d)
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b)
  return (x ^ (x >>> 16)) >>> 0
}

const salted = (gid: number, salt: number): number => (Math.imul(gid, 0x9e3779b1) + Math.imul(salt, 0x85ebca6b)) | 0

function hash01(gid: number, salt: number): number {
  const x = Math.sin((gid + 1) * 12.9898 + salt * 78.233) * 43758.5453
  return x - Math.floor(x)
}

/** 席 0..n-1 の位置を out の at 番目の星から書く(半径 1 = 32767)。 */
export function seatPositions({ gid, n, disk, frame, table }: Form, out: Int16Array, at = 0): void {
  if (n < 2) return void out.fill(0, at * 3, (at + n) * 3)
  const cells = disk ? TURNS : TIERS * SIDES
  const bands = table ? table.length / cells : 1
  // 帯ごとの、升目の濃さの累計。
  const sums = new Int32Array(bands * (cells + 1))
  if (table) {
    for (let b = 0; b < bands; b++) {
      for (let i = 0; i < cells; i++) sums[b * (cells + 1) + i + 1] = sums[b * (cells + 1) + i] + table[b * cells + i]
    }
  }
  const want = disk ? 2 * Math.sqrt(n) : n ** (2 / 3)
  let bits = 3
  while (1 << (bits + 1) <= want) bits++
  const [s2, s3, s4] = [2, 3, 4].map(s => salted(gid, s))
  const arms = hash01(gid, 1) < 0.72 ? 2 : 3
  const wind = (2.3 + 1.3 * hash01(gid, 2)) * (hash01(gid, 5) < 0.5 ? 1 : -1)
  const f = frame ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]
  for (let k = 0; k < n; k++) {
    const q = (k + 0.5) / n
    let r = 0
    for (let b = 0; b < bits; b++) r |= ((k >> b) & 1) << (bits - 1 - b)
    r ^= mix((k >> bits) + s3) & ((1 << bits) - 1)
    const u = (r + mix(k + s4) / 4294967296) / (1 << bits)
    let i: number
    let part: number
    if (table) {
      const row = Math.floor((k * bands) / n) * (cells + 1)
      const x = u * sums[row + cells]
      i = 0
      while (sums[row + i + 1] <= x) i++
      part = (x - sums[row + i]) / (sums[row + i + 1] - sums[row + i])
    } else {
      i = Math.floor(u * cells)
      part = u * cells - i
    }
    const side = mix(k + s2) / 4294967296
    let x: number
    let y: number
    let z: number
    if (disk) {
      const rd = 0.03 + 0.92 * q ** 0.72
      let th = (2 * Math.PI * (i + part)) / cells
      const grip = 0.8 * Math.min(1, Math.max(0, (rd - 0.08) / 0.25))
      th += wind * Math.log(rd + 0.12) - (grip / arms) * Math.sin(arms * th)
      x = rd * Math.cos(th)
      y = rd * Math.sin(th)
      z = (2 * side - 1) * (0.035 + 0.2 * Math.exp(-((rd / 0.17) ** 2)))
      const l = Math.max(1, Math.sqrt(x * x + y * y + z * z))
      x /= l
      y /= l
      z /= l
    } else {
      const rd = 0.97 * q ** 0.55
      const h = (2 * (Math.floor(i / SIDES) + part)) / TIERS - 1
      const ph = (2 * Math.PI * ((i % SIDES) + side)) / SIDES
      const s = Math.sqrt(Math.max(0, 1 - h * h))
      const [a, b, c] = [rd * s * Math.cos(ph), rd * s * Math.sin(ph), rd * h]
      if (frame) {
        x = f[0] * a + f[1] * b + f[2] * c
        y = (f[3] * a + f[4] * b + f[5] * c) * 0.8
        z = (f[6] * a + f[7] * b + f[8] * c) * 0.5
      } else [x, y, z] = [a, b, c]
    }
    const j = (at + k) * 3
    for (let c = 0; c < 3; c++) out[j + c] = Math.round((x * f[c] + y * f[c + 3] + z * f[c + 6]) * 32767)
  }
}

/** 詰めた席の番号(wu/atlas/seats.py の pack)を先頭から順に読む。 */
export class Seats {
  private readonly b: Uint8Array
  private at = 0

  constructor(b: Uint8Array) {
    this.b = b
  }

  next(bits: number): number {
    let v = 0
    for (let got = 0; got < bits;) {
      const free = 8 - (this.at & 7)
      const take = Math.min(free, bits - got)
      v |= ((this.b[this.at >> 3] >> (this.at & 7)) & ((1 << take) - 1)) << got
      got += take
      this.at += take
    }
    return v
  }
}
