// src/space/labels.ts
// 星図の文字: 画面上で重ならないように題名を選んで描く。
//
// 注意:
// - 優先度の高い順に置き、先に置いたものと重なる題名は出さない。
// - 出入りは題名ごとの濃さで追従させ、カメラを動かしてもちらつかせない。

export interface Label {
  key: string
  text: string
  x: number
  y: number
  size: number
  color: string
  alpha: number
  /** 大きいほど優先。 */
  rank: number
  weight?: number
}

const SERIF = '"Yu Mincho", "YuMincho", "Hiragino Mincho ProN", "Noto Serif JP", serif'

export class LabelPainter {
  private readonly shown = new Map<string, number>()
  private readonly widths = new Map<string, number>()

  /** boxes には文字を置いてはいけない領域を渡せる。濃さが変わっている途中なら true を返す。 */
  paint(ctx: CanvasRenderingContext2D, labels: Label[], dt: number, boxes: number[][] = []): boolean {
    let moving = false
    labels.sort((a, b) => b.rank - a.rank)
    const placed = [...boxes]
    const alive = new Set<string>()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    for (const l of labels) {
      const size = Math.round(l.size * 2) / 2
      const font = `${l.weight ?? 500} ${size}px ${SERIF}`
      const wk = `${size}|${l.text}`
      let w = this.widths.get(wk)
      if (w === undefined) {
        ctx.font = font
        w = ctx.measureText(l.text).width
        this.widths.set(wk, w)
        if (this.widths.size > 4000) this.widths.clear()
      }
      const x0 = l.x - w / 2 - 5
      const x1 = l.x + w / 2 + 5
      const y0 = l.y - size * 0.72
      const y1 = l.y + size * 0.72
      const free = !placed.some(b => x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1])
      if (free) placed.push([x0, y0, x1, y1])
      const prev = this.shown.get(l.key) ?? 0
      const goal = free ? 1 : 0
      let now = prev + (goal - prev) * (1 - Math.exp(-dt * (free ? 7 : 14)))
      if (Math.abs(goal - now) < 0.005) now = goal
      else moving = true
      alive.add(l.key)
      this.shown.set(l.key, now)
      const a = now * l.alpha
      if (a < 0.02) continue
      ctx.font = font
      ctx.globalAlpha = a * 0.8
      ctx.strokeStyle = '#04060d'
      ctx.lineWidth = Math.max(2.5, size * 0.24)
      ctx.strokeText(l.text, l.x, l.y)
      ctx.globalAlpha = a
      ctx.fillStyle = l.color
      ctx.fillText(l.text, l.x, l.y)
    }
    ctx.globalAlpha = 1
    for (const k of this.shown.keys()) if (!alive.has(k)) this.shown.delete(k)
    return moving
  }
}
