// src/data/atlas.ts
// アトラス(公開面)の読み込みと、星番号からの位置・所属の解決。
//
// 責務:
// - universe.json(分野・銀河団・銀河)と stars.bin(全記事の星)の取得・検証
// - 星番号 → 銀河 / 世界座標
//
// 注意:
// - 形式の契約は wu/atlas/build.py。SCHEMA_VERSION を変えるときは両方を直す。
// - 星は銀河順に並び、銀河内は被リンクの多い順(先頭ほど有名な記事)。

export const SCHEMA_VERSION = 1

export type Vec3 = [number, number, number]

export interface Field {
  key: string
  name: string
  color: string
}

export interface Macro {
  id: number
  x: number
  y: number
  z: number
  r: number
  n: number
  label: string
  field: number
}

export interface Galaxy {
  x: number
  y: number
  z: number
  r: number
  /** macros の添字。孤立記事は -1。 */
  macro: number
  start: number
  n: number
  kind: 'galaxy' | 'medium' | 'dust'
  label: string
  reps: [id: number, title: string][]
  near: number[]
}

export interface Universe {
  meta: { schema_version: number; generated_at: string; n_articles: number; n_links: number; dump_date?: string }
  fields: Field[]
  macros: Macro[]
  galaxies: Galaxy[]
}

/** まだ場所の届いていない星の印(local の値。実際の位置は ±32767 に収まる)。 */
export const UNPLACED = -32768

export interface Atlas extends Universe {
  /** 銀河中心からの相対位置(半径で割り 32767 倍)。 */
  local: Int16Array
  mag: Uint8Array
  /** 明るい順の星番号。 */
  order: Uint32Array
  /** 星が明るい順に少しずつ届くとき、届いた数を知らせる先を決める。 */
  onPlaced?: (tell: (shown: number) => void) => void
  /** 銀河の中の細かい位置を読む(静的サイト版は、近くで見る銀河の分だけを後から読む)。 */
  refine?: (gals: Iterable<number>) => Promise<void>
  /** 細かい位置が届いた銀河を知らせる先を決める。 */
  onRefined?: (tell: (gal: number) => void) => void
}

/** 細かい位置が届くまでの、座標のずれの最大(銀河の半径に対する比。各軸)。 */
export const COARSE = 128 / 32767

export const isPlaced = (a: Atlas, id: number): boolean => a.local[id * 3] !== UNPLACED

/** stars.bin を検証して配列へ分ける。 */
export function decodeStars(buf: ArrayBuffer, n: number): { local: Int16Array; mag: Uint8Array } {
  const head = new Uint8Array(buf, 0, 4)
  if (String.fromCharCode(...head) !== 'WUA1') throw new Error('stars.bin の形式が違います')
  const count = new DataView(buf).getUint32(4, true)
  if (count !== n || buf.byteLength !== 8 + 7 * n) {
    throw new Error('universe.json と stars.bin の版が一致しません(出版し直してください)')
  }
  return { local: new Int16Array(buf, 8, n * 3), mag: new Uint8Array(buf, 8 + 6 * n, n) }
}

async function fetchWithProgress(url: string, onProgress: (p: number) => void): Promise<ArrayBuffer> {
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`)
  const total = Number(res.headers.get('Content-Length') ?? 0)
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    got += value.length
    if (total > 0) onProgress(got / total)
  }
  const out = new Uint8Array(got)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out.buffer
}

export async function loadAtlas(onProgress: (p: number) => void): Promise<Atlas> {
  const res = await fetch('/atlas/universe.json')
  if (!res.ok) {
    throw new Error('データがありません。python -m wu run publish と python -m wu serve を実行してください')
  }
  const u = (await res.json()) as Universe
  if (u.meta.schema_version !== SCHEMA_VERSION) {
    throw new Error(`データ形式 ${u.meta.schema_version} には対応していません(対応: ${SCHEMA_VERSION})`)
  }
  const v = encodeURIComponent(u.meta.generated_at)
  const buf = await fetchWithProgress(`/atlas/stars.bin?v=${v}`, onProgress)
  const stars = decodeStars(buf, u.meta.n_articles)
  return { ...u, ...stars, order: byBrightness(stars.mag) }
}

/** 星の属する銀河番号(二分探索)。 */
export function galaxyOf(galaxies: { start: number; n: number }[], id: number): number {
  let lo = 0
  let hi = galaxies.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (galaxies[mid].start <= id) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** 星の世界座標。場所がまだ届いていなければ、属する銀河の中心。 */
export function starPosition(a: Atlas, id: number, gal = galaxyOf(a.galaxies, id)): Vec3 {
  const g = a.galaxies[gal]
  if (!isPlaced(a, id)) return [g.x, g.y, g.z]
  const k = g.r / 32767
  return [
    g.x + a.local[id * 3] * k,
    g.y + a.local[id * 3 + 1] * k,
    g.z + a.local[id * 3 + 2] * k,
  ]
}

export function fieldOf(a: Universe, gal: number): Field {
  const m = a.galaxies[gal].macro
  return a.fields[m >= 0 ? a.macros[m].field : a.fields.length - 1]
}

/** 明るい順の星番号(8bit の値なので計数ソート)。 */
export function byBrightness(mag: Uint8Array): Uint32Array {
  const at = new Uint32Array(257)
  for (let i = 0; i < mag.length; i++) at[256 - mag[i]]++
  for (let i = 1; i < 257; i++) at[i] += at[i - 1]
  const out = new Uint32Array(mag.length)
  for (let i = 0; i < mag.length; i++) out[at[255 - mag[i]]++] = i
  return out
}
