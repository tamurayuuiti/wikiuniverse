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
// - 画像は、1 コマに要る題名をまとめて 1 枚(シート)に描く。1 つずつ作ると何倍も遅い。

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

/** 題名を並べて描いた 1 枚の画像。 */
interface Sheet {
  image: ImageBitmap
  keys: string[]
}

interface Sprite {
  sheet: Sheet
  /** シートの中の場所と大きさ。 */
  x: number
  y: number
  w: number
  h: number
  /** 画像の中の文字の大きさ(px)。 */
  px: number
  color: string
}

interface Wanted {
  text: string
  color: string
  weight: number
  px: number
  w: number
}

/** 出ている題名の状態。 */
interface Shown {
  text: string
  /** 大きさ 1px あたりの幅。 */
  unit: number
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
/** 1 コマに、画像を作るのに使う時間と、幅を測るのに使う時間(ms)、文字に戻す数。 */
const SPRITE_MS = 2
const MEASURE_MS = 1
const CRISP = 6
/** 1 枚のシートに並べる題名の数の上限と、シートの幅(px)。 */
const BATCH = 24
const SHEET = 512
/** 画像の中の文字の大きさ。画面での大きさの 2 倍以上になる最小のものを使う。 */
const TIERS = [26, 36, 56]
/** 大きくなった題名の画像を、画面の何倍の細かさを切るまで使い続けるか(作り直しを減らす)。 */
const FINE = 1.25
/** 重なりを調べる帯の高さ(px)。 */
const BAND = 32
/** 覚えておく画像の画素数の合計。 */
const KEEP = 8e6

const fontOf = (weight: number, size: number): string => `${weight} ${size}px ${SERIF}`
const edge = (size: number): number => Math.max(2.5, size * 0.24)

function context(): CanvasRenderingContext2D {
  return document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D
}

/** 置いた長方形を横長の帯に分けて覚え、近くのものとだけ重なりを調べる。 */
export class Taken {
  private readonly bands = new Map<number, number[]>()

  add(x0: number, y0: number, x1: number, y1: number): void {
    for (let k = Math.floor(y0 / BAND); k <= Math.floor(y1 / BAND); k++) {
      const band = this.bands.get(k)
      if (band) band.push(x0, y0, x1, y1)
      else this.bands.set(k, [x0, y0, x1, y1])
    }
  }

  hits(x0: number, y0: number, x1: number, y1: number): boolean {
    for (let k = Math.floor(y0 / BAND); k <= Math.floor(y1 / BAND); k++) {
      const b = this.bands.get(k)
      if (!b) continue
      for (let i = 0; i < b.length; i += 4) {
        if (x0 < b[i + 2] && x1 > b[i] && y0 < b[i + 3] && y1 > b[i + 1]) return true
      }
    }
    return false
  }
}

export class LabelPainter {
  private readonly shown = new Map<string, Shown>()
  private readonly widths = new Map<string, number>()
  /** 太さごとの、幅を測る係(書体を切り替えずに使う)。 */
  private readonly rulers = new Map<number, CanvasRenderingContext2D>()
  private readonly sprites = new Map<string, Sprite>()
  /** 古い順。 */
  private readonly sheets: Sheet[] = []
  private pixels = 0
  /** 題名 1 つの画像を作るのに掛かる時間の見積もり(ms)。 */
  private cost = 0.5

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

  /** 題名の画像。無ければ wanted に加え、次のコマまでに作る。 */
  private spriteOf(l: Label, weight: number, unit: number, wanted: Map<string, Wanted>): Sprite | null {
    const px = TIERS.find(t => t >= l.size * 2) ?? TIERS[TIERS.length - 1]
    const key = `${px}|${weight}|${l.color}|${l.text}`
    const s = this.sprites.get(key)
    if (!s && wanted.size < BATCH) wanted.set(key, { text: l.text, color: l.color, weight, px, w: Math.ceil(unit * px + px * 0.5) })
    return s ?? null
  }

  /** 頼まれた題名を、時間の許す数だけ 1 枚に描く。 */
  private make(wanted: Map<string, Wanted>): void {
    const t0 = performance.now()
    const some = [...wanted].slice(0, Math.max(1, Math.floor(SPRITE_MS / this.cost)))
    // 左から並べ、はみ出したら次の段へ。隣がにじまないように間を空ける。
    let [x, y, row, width] = [0, 0, 0, 0]
    const spots = some.map(([key, t]) => {
      const h = Math.ceil(t.px * 1.7)
      if (x > 0 && x + t.w > SHEET) {
        x = 0
        y += row
        row = 0
      }
      const spot = { key, t, x, y, h }
      x += t.w + 2
      row = Math.max(row, h + 2)
      width = Math.max(width, x)
      return spot
    })
    const c = new OffscreenCanvas(width, y + row)
    // 作る時間を量れるよう、その場で描かれる方式を選ぶ。
    const g = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.lineJoin = 'round'
    for (const { t, x, y, h } of spots) {
      g.font = fontOf(t.weight, t.px)
      g.globalAlpha = 0.8
      g.strokeStyle = '#04060d'
      g.lineWidth = edge(t.px / 2) * 2
      g.strokeText(t.text, x + t.w / 2, y + h / 2)
      g.globalAlpha = 1
      g.fillStyle = t.color
      g.fillText(t.text, x + t.w / 2, y + h / 2)
    }
    // 変わらない画像にして、毎コマ送り直させない。
    const sheet = { image: c.transferToImageBitmap(), keys: some.map(([key]) => key) }
    this.sheets.push(sheet)
    this.pixels += c.width * c.height
    for (const { key, t, x, y, h } of spots) this.sprites.set(key, { sheet, x, y, w: t.w, h, px: t.px, color: t.color })
    while (this.pixels > KEEP && this.sheets.length > 1) {
      const old = this.sheets.shift() as Sheet
      this.pixels -= old.image.width * old.image.height
      old.keys.forEach(k => this.sprites.delete(k))
    }
    this.cost = this.cost * 0.7 + ((performance.now() - t0) / some.length) * 0.3
  }

  /** boxes には文字を置いてはいけない領域を渡せる。描き切れていないか、濃さが変わっている途中なら true を返す。 */
  paint(ctx: CanvasRenderingContext2D, labels: Label[], dt: number, boxes: number[][] = []): boolean {
    let moving = false
    let crisp = CRISP
    const wanted = new Map<string, Wanted>()
    let measuring = MEASURE_MS
    labels.sort((a, b) => b.rank - a.rank)
    const fine = Math.max(FINE, ctx.getTransform().a)
    const taken = new Taken()
    for (const [x0, y0, x1, y1] of boxes) taken.add(x0, y0, x1, y1)
    const alive = new Set<string>()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    for (const l of labels) {
      const weight = l.weight ?? 500
      const size = Math.round(l.size * 2) / 2
      let s = this.shown.get(l.key)
      if (!s) {
        if (measuring <= 0) {
          moving = true // 名の知れたものから順に、次のコマで測る
          continue
        }
        const t0 = performance.now()
        s = {
          text: l.text, unit: this.widthOf(l.text, weight), alpha: 0, x: l.x, y: l.y, size: l.size, still: 0, crisp: 0, sprite: null,
        }
        this.shown.set(l.key, s)
        measuring -= performance.now() - t0
      }
      if (s.text !== l.text) {
        s.text = l.text
        s.unit = this.widthOf(l.text, weight)
        s.sprite = null
      }
      const w = s.unit * size
      const x0 = l.x - w / 2 - 5
      const x1 = l.x + w / 2 + 5
      const y0 = l.y - size * 0.72
      const y1 = l.y + size * 0.72
      const free = !taken.hits(x0, y0, x1, y1)
      if (free) taken.add(x0, y0, x1, y1)
      alive.add(l.key)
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
        const old = s.sprite
        if (!old || old.color !== l.color || old.px < l.size * fine) s.sprite = this.spriteOf(l, weight, s.unit, wanted) ?? old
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
        const { sheet, x, y, w, h, px } = s.sprite
        const k = l.size / px
        ctx.globalAlpha = a
        ctx.drawImage(sheet.image, x, y, w, h, l.x - (w * k) / 2, l.y - (h * k) / 2, w * k, h * k)
      }
    }
    ctx.globalAlpha = 1
    if (wanted.size) {
      this.make(wanted)
      moving = true
    }
    for (const k of this.shown.keys()) if (!alive.has(k)) this.shown.delete(k)
    return moving
  }
}
