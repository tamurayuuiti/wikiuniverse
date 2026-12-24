// src/space/color.ts
// 色の計算(画面の色のまま扱い、色空間の変換はしない)。

export type Rgb = [number, number, number]

/** '#rrggbb' → 0〜1 の 3 つの値。 */
export function rgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

/** 色相・鮮やかさ・明るさを、v(−0.5〜0.5)に応じて少し振る。 */
export function sway([r, g, b]: Rgb, v: number): Rgb {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let h = 0
  let s = 0
  const l = (max + min) / 2
  if (d > 0) {
    s = l <= 0.5 ? d / (max + min) : d / (2 - max - min)
    h = (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) / 6
  }
  h = (h + v * 0.055 + 1) % 1
  s = Math.min(1, s * (0.92 + v * 0.16))
  const m = Math.min(1, l * (1 + v * 0.18))
  const q = m <= 0.5 ? m * (1 + s) : m + s - m * s
  const p = 2 * m - q
  const at = (t: number): number => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * 6 * (2 / 3 - x)
    return p
  }
  return [at(h + 1 / 3), at(h), at(h - 1 / 3)]
}
