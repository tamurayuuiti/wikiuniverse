// src/space/constellation.ts
// 関連記事を「星座」として並べる 2 次元配置。
//
// 責務:
// - 中心(選んだ記事)のまわりに、関連の深いものほど近く、互いにリンクする
//   ものどうしが隣り合うように置く
//
// 注意:
// - 題名は横に長いので、横方向の距離を縮めた尺度で反発させる(文字の重なり防止)。
// - 決定的: 同じ記事はいつも同じ星座になる(覚えられることに意味がある)。

export interface Node2 {
  x: number
  y: number
}

const SQUASH = 0.42

/** scores は 0..1(先頭が最も近い)。返り値は縦横とも -1..1 に収まる。 */
export function arrange(scores: number[], web: [number, number][]): Node2[] {
  const n = scores.length
  const want = scores.map((s, i) => 0.42 + 0.58 * (0.5 * (i / Math.max(1, n - 1)) + 0.5 * (1 - s)))
  const p: Node2[] = scores.map((_, i) => {
    const a = i * 2.399963 + 0.6
    return { x: Math.cos(a) * want[i] * 1.4, y: Math.sin(a) * want[i] }
  })
  for (let step = 0; step < 260; step++) {
    const heat = 0.09 * (1 - step / 260) + 0.004
    const f = p.map(() => ({ x: 0, y: 0 }))
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = (p[i].x - p[j].x) * SQUASH
        const dy = p[i].y - p[j].y
        const d2 = dx * dx + dy * dy + 1e-4
        const k = 0.034 / d2
        f[i].x += (dx * k) / SQUASH
        f[i].y += dy * k
        f[j].x -= (dx * k) / SQUASH
        f[j].y -= dy * k
      }
      // 中心の題名を空けつつ、関連度で決めた軌道へ引く(軌道は横長の楕円)。
      const ex = p[i].x / 1.5
      const r = Math.hypot(ex, p[i].y) + 1e-6
      const pull = (want[i] - r) * 2.2
      f[i].x += (ex / r) * pull * 1.5
      f[i].y += (p[i].y / r) * pull
    }
    for (const [a, b] of web) {
      const dx = p[b].x - p[a].x
      const dy = p[b].y - p[a].y
      f[a].x += dx * 0.12
      f[a].y += dy * 0.12
      f[b].x -= dx * 0.12
      f[b].y -= dy * 0.12
    }
    for (let i = 0; i < n; i++) {
      const m = Math.hypot(f[i].x, f[i].y) + 1e-9
      const s = Math.min(m, 1) * heat
      p[i].x += (f[i].x / m) * s
      p[i].y += (f[i].y / m) * s
    }
  }
  const mx = Math.max(1e-6, ...p.map(q => Math.abs(q.x)))
  const my = Math.max(1e-6, ...p.map(q => Math.abs(q.y)))
  return p.map(q => ({ x: q.x / mx, y: q.y / my }))
}
