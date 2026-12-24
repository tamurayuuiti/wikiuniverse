// src/space/labels.ts
// 星図の文字: 画面上で重ならないように題名を選んで描く。
//
// 注意:
// - 優先度の高い順に置き、先に置いたものと重なる題名は出さない。
// - 出入りは題名ごとの濃さで追従させ、カメラを動かしてもちらつかせない。
// - 縁取りのある文字は、大きさや位置が変わるたびに字形を起こし直すので重い。動いている間
//   (飛行・拡大縮小)は、一度だけ描いた画像を伸縮して使い、落ち着いたら文字で描き直す。
// - 字形を起こす仕事は 1 コマに少しずつ進める。間に合わない題名は、前の大きさか画像のまま描き、
//   まだ何も無ければ現れるのを待たせる。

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

interface Sprite {
  image: ImageBitmap
  /** 画像の中の文字の大きさ(px)。 */
  px: number
}

/** 出ている題名の状態。 */
interface Shown {
  alpha: number
  x: number
  y: number
  size: number
  /** ほとんど動かないまま続いたコマの数。 */
  still: number
  /** 文字で描くときの大きさ(0 = まだ起こしていない)。 */
  crisp: number
  sprite: Sprite | null
}

const SERIF = '"Yu Mincho", "YuMincho", "Hiragino Mincho ProN", "Noto Serif JP", serif'
/** 幅を測る大きさ。ほかの大きさの幅は比例で求める。 */
const REF = 20
/** 1 コマでの大きさと位置の変化がこれより小さければ、止まっているとみなす(px)。 */
const STILL = 0.02
const STEP = 1
/** 1 コマに、画像を作るのに使う時間(ms)と、文字に戻す数。 */
const SPRITE_MS = 2
const CRISP = 6
/** 画像の中の文字の大きさ。画面での大きさの 2 倍以上になる最小のものを使う。 */
const TIERS = [26, 36, 56]
/** 覚えておく画像の画素数の合計。 */
const KEEP = 8e6

const fontOf = (weight: number, size: number): string => `${weight} ${size}px ${SERIF}`
const edge = (size: number): number => Math.max(2.5, size * 0.24)

function context(): CanvasRenderingContext2D {
  return document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D
}

export class LabelPainter {
  private readonly shown = new Map<string, Shown>()
  private readonly widths = new Map<string, number>()
  /** 太さごとの、幅を測る係(書体を切り替えずに使う)。 */
  private readonly rulers = new Map<number, CanvasRenderingContext2D>()
  private readonly sprites = new Map<string, Sprite>()
  private pixels = 0

  /** 大きさ 1px あたりの幅。 */
  private widthOf(text: string, weight: number): number {
    const key = `${weight}|${text}`
    let w = this.widths.get(key)
    if (w === undefined) {
      let ruler = this.rulers.get(weight)
      if (!ruler) {
        ruler = context()
        ruler.font = fontOf(weight, REF)
        this.rulers.set(weight, ruler)
      }
      w = ruler.measureText(text).width / REF
      if (this.widths.size > 20_000) this.widths.clear()
      this.widths.set(key, w)
    }
    return w
  }

  /** 題名の画像。無ければ、time が許すときだけ作る。 */
  private spriteOf(l: Label, weight: number, time: { left: number }): Sprite | null {
    const px = TIERS.find(t => t >= l.size * 2) ?? TIERS[TIERS.length - 1]
    const key = `${px}|${weight}|${l.color}|${l.text}`
    let s = this.sprites.get(key)
    if (s) {
      this.sprites.delete(key) // 最近使ったものを末尾へ
      this.sprites.set(key, s)
      return s
    }
    if (time.left <= 0) return null
    const t0 = performance.now()
    const w = Math.ceil(this.widthOf(l.text, weight) * px + px * 0.5)
    const h = Math.ceil(px * 1.7)
    const c = new OffscreenCanvas(w, h)
    // 作る時間を量れるよう、その場で描かれる方式を選ぶ。
    const g = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.lineJoin = 'round'
    g.font = fontOf(weight, px)
    g.globalAlpha = 0.8
    g.strokeStyle = '#04060d'
    g.lineWidth = edge(px / 2) * 2
    g.strokeText(l.text, w / 2, h / 2)
    g.globalAlpha = 1
    g.fillStyle = l.color
    g.fillText(l.text, w / 2, h / 2)
    s = { image: c.transferToImageBitmap(), px } // 変わらない画像にして、毎コマ送り直させない
    this.sprites.set(key, s)
    this.pixels += w * h
    for (const [k, old] of this.sprites) {
      if (this.pixels <= KEEP) break
      this.sprites.delete(k)
      this.pixels -= old.image.width * old.image.height
    }
    time.left -= performance.now() - t0
    return s
  }

  /** boxes には文字を置いてはいけない領域を渡せる。描き切れていないか、濃さが変わっている途中なら true を返す。 */
  paint(ctx: CanvasRenderingContext2D, labels: Label[], dt: number, boxes: number[][] = []): boolean {
    let moving = false
    let crisp = CRISP
    const time = { left: SPRITE_MS }
    labels.sort((a, b) => b.rank - a.rank)
    const placed = [...boxes]
    const alive = new Set<string>()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    for (const l of labels) {
      const weight = l.weight ?? 500
      const size = Math.round(l.size * 2) / 2
      const w = this.widthOf(l.text, weight) * size
      const x0 = l.x - w / 2 - 5
      const x1 = l.x + w / 2 + 5
      const y0 = l.y - size * 0.72
      const y1 = l.y + size * 0.72
      const free = !placed.some(b => x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1])
      if (free) placed.push([x0, y0, x1, y1])
      alive.add(l.key)
      let s = this.shown.get(l.key)
      if (!s) {
        s = { alpha: 0, x: l.x, y: l.y, size: l.size, still: 0, crisp: 0, sprite: null }
        this.shown.set(l.key, s)
      }
      const rests = Math.abs(l.size - s.size) < STILL && Math.hypot(l.x - s.x, l.y - s.y) < STEP
      s.still = rests ? s.still + 1 : 0
      s.x = l.x
      s.y = l.y
      s.size = l.size
      const goal = free ? 1 : 0
      if (goal === 0 && s.alpha === 0) continue

      const settled = s.still > 2
      if (settled && s.crisp !== size) {
        if (crisp > 0) {
          crisp--
          s.crisp = size
        } else moving = true
      }
      if (!settled || !s.crisp) {
        s.sprite = this.spriteOf(l, weight, time) ?? s.sprite
        if (!s.sprite && !s.crisp) {
          moving = true
          continue
        }
        if (s.sprite) s.crisp = 0
      }

      s.alpha += (goal - s.alpha) * (1 - Math.exp(-dt * (free ? 7 : 14)))
      if (Math.abs(goal - s.alpha) < 0.005) s.alpha = goal
      else moving = true
      const a = s.alpha * l.alpha
      if (a < 0.02) continue
      if (s.crisp) {
        ctx.font = fontOf(weight, s.crisp)
        ctx.globalAlpha = a * 0.8
        ctx.strokeStyle = '#04060d'
        ctx.lineWidth = edge(s.crisp)
        ctx.strokeText(l.text, l.x, l.y)
        ctx.globalAlpha = a
        ctx.fillStyle = l.color
        ctx.fillText(l.text, l.x, l.y)
      } else if (s.sprite) {
        const { image, px } = s.sprite
        const k = l.size / px
        ctx.globalAlpha = a
        ctx.drawImage(image, l.x - (image.width * k) / 2, l.y - (image.height * k) / 2, image.width * k, image.height * k)
      }
    }
    ctx.globalAlpha = 1
    for (const k of this.shown.keys()) if (!alive.has(k)) this.shown.delete(k)
    return moving
  }
}
