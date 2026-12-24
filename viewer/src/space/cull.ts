// src/space/cull.ts
// どの星を描くか: 銀河ごとの範囲を並べ、続いているものはつなぐ。
//
// 注意:
// - 星は銀河順に並び、銀河の中は明るい順(data/atlas.ts)。だから「明るい方から k 個」は、
//   どの銀河でも先頭からの続きになる。

interface Span {
  start: number
  n: number
}

/** 明るい順の先頭 k 個のうち、各銀河に属する数。 */
export function brightest(galaxies: Span[], mag: Uint8Array, order: Uint32Array, k: number): Uint32Array {
  if (k >= order.length) return Uint32Array.from(galaxies, g => g.n)
  if (k <= 0) return new Uint32Array(galaxies.length)
  const last = order[k - 1]
  const m = mag[last]
  return Uint32Array.from(galaxies, g => {
    let lo = 0
    let hi = g.n
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const id = g.start + mid
      if (mag[id] > m || (mag[id] === m && id <= last)) lo = mid + 1
      else hi = mid
    }
    return lo
  })
}

/** 見える銀河の範囲を firsts と counts に書き、その数を返す。 */
export function ranges(
  galaxies: Span[], counts: Uint32Array, seen: (gal: number) => boolean, firsts: Int32Array, lengths: Int32Array,
): number {
  let k = 0
  let end = -1
  for (let i = 0; i < galaxies.length; i++) {
    const n = counts[i]
    if (n === 0 || !seen(i)) continue
    const { start } = galaxies[i]
    if (start === end) lengths[k - 1] += n
    else {
      firsts[k] = start
      lengths[k++] = n
    }
    end = start + n
  }
  return k
}
