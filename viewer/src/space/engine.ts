// src/space/engine.ts
// 宇宙の描画エンジン: 星・リンク・星座・航路・文字を描き、入力を受ける。
//
// 責務:
// - 画面の状態(store.scene)が変わったら、行き先を決めて飛ぶ
// - WebGL(星と実リンク)と、その上に重ねる 2D canvas(文字・星座・航路)の描画
// - 指しているものの判定(星・銀河・星座の節)とクリックの解釈
// - 処理が重い環境での画質の自動調整(解像度 → 暗い星の数の順に落とす)
//
// 注意:
// - 状態を直接書くのは hover・started・playing だけ。移動や選択は voyage.ts を呼ぶ。
// - 描くのは要るときだけ。動いている間は毎コマ、星の瞬きだけなら毎秒 8 回、「動きを減らす」
//   設定で静止していれば描かない。新しい動きを足すときは、続く間 stale(星)か ink(文字と線)を
//   立てる(ease を使えば立つ)。外からの変化は wake か touch で知らせる。
// - three の既製の材質は使えない(シェーダを組み込んでいない。vite.config.ts の slimThree)。
// - 星座の節は「本物の星の位置」から飛んでくる。並べ替えは見やすさのためで、
//   実際の位置は宇宙のあちこちにあることを、登場の動きで伝える。

import * as THREE from 'three'
import type { Article, Brief, Related, Stop } from '@/data/api'
import type { Atlas, Vec3 } from '@/data/atlas'
import { COARSE, fieldOf, galaxyOf, isPlaced, starPosition } from '@/data/atlas'
import { stopsOf, useStore } from '@/state/store'
import type { ArticleScene, Hover, RouteScene, State } from '@/state/store'
import { choose, deselect, openGalaxy, stepBack, visitStop } from '@/state/voyage'
import { arrange } from './constellation'
import { Glow } from './glow'
import { LabelPainter } from './labels'
import type { Label } from './labels'
import { Rig, eyeOf } from './rig'
import type { View } from './rig'
import { Stars } from './stars'
import { Titles } from './titles'

const FOV = 46
const HOME: View = { target: [-95, 0, 0], dist: 1950, yaw: -1.25, pitch: 0.95 }
const INK = '#eef2ff'
/** 自動の旅で各駅にとどまる時間(字幕を読み終えられる長さ)。 */
const STAY_SECS = 5.5
/** 星の位置のずれがこの大きさ(画面の px)になる前に、細かい位置を読む。 */
const BLUR = 0.75
/** 静止中に描き直す間隔(ms)。瞬きの明るさの変化が、1 回で 2 段階(8bit)ほどに収まる。 */
const REST = 125
/** 「動きを減らす」設定で静止している間に、画面の道具の位置を見直す間隔(ms)。星は描かない。 */
const LOOK = 200
/** 開始前のゆっくりした回転の速さ(ラジアン毎秒)。 */
const DRIFT = 0.018
/** 年や日付の記事は、どこでも上位に来て名札を占めるので出さない(指せば出る)。 */
const DATE = /^(紀元前)?\d+(年|月|世紀)/

const LINK_VERT = /* glsl */ `
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
in vec3 position;
in vec3 color;
out vec3 vColor;
void main() {
  vColor = color;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}`

const LINK_FRAG = /* glsl */ `
precision highp float;
uniform float uAlpha;
in vec3 vColor;
out vec4 color;
void main() { color = vec4(vColor, uAlpha); }`

interface Placed {
  x: number
  y: number
  depth: number
}

interface Constellation {
  article: Brief
  /** 関連記事とそのつながり(中身が届くまでは空)。 */
  related: Related[]
  web: [number, number][]
  center: Vec3
  home: Vec3[]
  spot: { x: number; y: number }[]
  colors: string[]
  born: number
  /** 着いたか、途中で触れられたか(どちらも、中身がそろっていれば星座を集める)。 */
  landed: boolean
}

function openRenderer(): THREE.WebGLRenderer {
  const sorry = 'この端末かブラウザでは 3D の表示(WebGL 2)を使えません。別のブラウザか、ハードウェア支援を有効にしてお試しください'
  let r: THREE.WebGLRenderer
  try {
    r = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' })
  } catch {
    throw new Error(sorry)
  }
  if (!r.capabilities.isWebGL2) throw new Error(sorry)
  return r
}

export class Engine {
  private readonly atlas: Atlas
  private readonly root: HTMLElement
  private readonly renderer: THREE.WebGLRenderer
  private readonly canvas2: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.02, 20000)
  private readonly stars: Stars
  private readonly glow: Glow
  private readonly rig = new Rig({ ...HOME, dist: 3400, pitch: 1.3, yaw: -2.0 })
  private readonly labels = new LabelPainter()
  private readonly titles = new Titles(() => this.touch())
  private readonly abort = new AbortController()
  private readonly calm = matchMedia('(prefers-reduced-motion: reduce)').matches
  private readonly fieldColor: string[]
  private readonly vec = new THREE.Vector3()
  private links: THREE.LineSegments | null = null
  private linkOf: Article | Stop | null = null
  private linkGain = 0
  private linkCount = 1
  private sky: Constellation | null = null
  /** 視点が寄っている星と、そのとき分かっていた位置。 */
  private seat: { star: Brief; at: Vec3 } | null = null
  /** 場所の届いていない駅があるまま、航路の全体の眺めを決めたか。 */
  private vague = false
  private unsub: () => void = () => {}
  private raf = 0
  private timer = 0
  /** 次のコマまで間を空けているか。 */
  private resting = false
  /** 次のコマで描き直すもの: 星と全部 / 文字と線だけ。 */
  private stale = true
  private ink = true
  /** 瞬きと開始前の回転のために、次に星を描く時刻。 */
  private starsDue = 0
  /** 開始前の回転の、まだ視点に加えていない分(ラジアン)。 */
  private turn = 0
  /** 直前のコマが、星を描き、間を空けずに今のコマへ続いたか。 */
  private steady = false
  private w = 1
  private h = 1
  private dpr = 1
  private shift = 0
  private shiftGoal = 0
  private rise = 0.17
  private mapFade = 1
  private boxes: number[][] = []
  private boxDue = 0
  private last = 0
  private time = 0
  private gain = 1
  private stay = 0
  private stopView: View | null = null
  private hop = false
  private pointer: { x: number; y: number } | null = null
  private readonly touches = new Map<number, { x: number; y: number }>()
  private moved = 0
  private pinch = 0
  /** 指しているものを調べ直す必要があるか。 */
  private aim = false
  private pickDue = 0
  private fineDue = 0
  private clicked = -Infinity
  private slow = 0
  private quality = 0
  /** 今の画質で、描く速さを確かめたコマの数。 */
  private seen = 0

  constructor(root: HTMLElement, atlas: Atlas) {
    this.root = root
    this.atlas = atlas
    this.renderer = openRenderer()
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace // 現像(glow.ts)で画面の色まで作る
    this.renderer.autoClear = false
    this.renderer.setClearColor(0x000000, 0)
    THREE.ColorManagement.enabled = false
    this.canvas2 = document.createElement('canvas')
    root.append(this.renderer.domElement, this.canvas2)
    const ctx = this.canvas2.getContext('2d')
    if (!ctx) throw new Error('2D canvas を初期化できません')
    this.ctx = ctx
    this.stars = new Stars(atlas)
    atlas.onPlaced?.(shown => {
      this.stars.setShown(shown)
      this.reseat()
      this.wake()
    })
    atlas.onRefined?.(gal => {
      this.stars.refined(atlas.galaxies[gal].start, atlas.galaxies[gal].n)
      this.reseat()
      this.wake()
    })
    this.glow = new Glow(this.renderer)
    this.scene.add(this.stars.points)
    this.camera.up.set(0, 0, 1)
    this.fieldColor = atlas.fields.map(f => f.color)
    this.bindInput()
    new ResizeObserver(() => this.resize()).observe(root)
    this.resize()
    this.applyWeights()
    this.unsub = useStore.subscribe((s, p) => this.onState(s, p))
    this.rig.flyTo(this.home(), undefined, this.calm)
    this.onState(useStore.getState(), { ...useStore.getState(), scene: { kind: 'universe' } })
    this.last = performance.now()
    this.raf = requestAnimationFrame(this.frame)
  }

  dispose(): void {
    cancelAnimationFrame(this.raf)
    window.clearTimeout(this.timer)
    this.unsub()
    this.abort.abort()
    this.clearLinks()
    this.stars.dispose()
    this.glow.dispose()
    this.renderer.dispose()
    this.root.replaceChildren()
  }

  // ---- 状態 → 行き先 -------------------------------------------------------

  private onState(s: State, p: State): void {
    this.touch()
    if (s.fields !== p.fields) this.applyWeights()
    if (s.scene === p.scene) return
    this.stale = true
    this.applyWeights()
    const sc = s.scene
    // 着いたときには細かい位置で見えるよう、飛び立つ前に読み始める。
    if (sc.kind === 'galaxy') this.refine([sc.gal])
    else if (sc.kind === 'article') this.refine([sc.article.galaxy])
    else if (sc.kind === 'route') this.refine(sc.plan.options.flatMap(o => o.stops.map(x => x.galaxy)))
    if (sc.kind === 'route' && p.scene.kind === 'route' && sc.at === p.scene.at && sc.pick === p.scene.pick
      && sc.plan !== p.scene.plan && sc.plan.options[0] === p.scene.plan.options[0]) {
      // 同じ航路に、別の道が見つかって加わった。旅の途中なら眺めは変えない。
      if (sc.at < 0 && sc.plan.options.length > p.scene.plan.options.length) this.fly(this.wholeRoute(sc))
      return
    }
    if (sc.kind === 'article' && p.scene.kind === 'article' && sc.article.id === p.scene.article.id
      && (sc.detail !== p.scene.detail || sc.article !== p.scene.article || sc.lost !== p.scene.lost)) {
      this.fillArticle(sc) // 飛び立った後に中身が届いた
      return
    }
    if (sc.kind === 'route' && p.scene.kind === 'route' && p.scene.plan.yet && sc.plan.from.id === p.scene.plan.from.id
      && sc.plan.to.id === p.scene.plan.to.id) {
      // 両端へ向けて飛び立った後に、道が分かった(分からなかったときは、そのまま)。
      if (!sc.plan.yet) this.rig.redirect(this.wholeRoute(sc), this.calm)
      this.vague = this.unplaced(sc)
      return
    }
    this.seat = null
    this.vague = false
    if (sc.kind !== 'article') this.sky = null
    if (sc.kind !== 'route') this.hop = false
    this.clearLinks()
    // パネルに隠れない位置へ、注視点を画面の左へ寄せる。
    this.shiftGoal = sc.kind === 'universe' || this.w < 900 ? 0 : 175
    if (sc.kind === 'universe') {
      if (!sc.stay) this.fly(this.home())
    } else if (sc.kind === 'galaxy') {
      const g = this.atlas.galaxies[sc.gal]
      this.fly({ target: [g.x, g.y, g.z], dist: Math.max(g.r * 3.1, 2), pitch: 0.95 })
    } else if (sc.kind === 'article') this.enterArticle(sc)
    else this.enterRoute(sc, p.scene.kind === 'route' ? p.scene : null)
  }

  /** 縦長の画面でも、題や検索欄のある導入の間も、全体が入る距離から眺める。 */
  private home(): View {
    return { ...HOME, dist: HOME.dist * Math.max(1, 1.3 / (this.w / this.h)) * (useStore.getState().started ? 1 : 1.35) }
  }

  private fly(to: Partial<View>, done?: () => void): void {
    this.rig.flyTo(to, done, this.calm)
  }

  private enterArticle(sc: ArticleScene): void {
    const { atlas } = this
    const a = sc.article
    const g = atlas.galaxies[a.galaxy]
    const center = starPosition(atlas, a.id, a.galaxy)
    this.seat = { star: a, at: center }
    const dist = Math.min(26, Math.max(3.2, g.r * 0.5))
    this.sky = {
      article: a,
      center,
      related: [],
      web: [],
      home: [],
      spot: [],
      colors: [],
      born: Infinity,
      landed: false,
    }
    const sky = this.sky
    if (sc.detail) this.fillArticle(sc)
    this.fly({ target: center, dist, pitch: Math.min(0.9, Math.max(0.35, this.rig.view.pitch)) }, () => this.gather(sky))
  }

  /** 開いている記事の中身を、星座と線に反映する。 */
  private fillArticle({ article, detail }: ArticleScene): void {
    const { atlas, sky } = this
    if (!sky) return
    sky.article = article
    if (!detail || sky.related === detail.related) return
    sky.related = detail.related
    sky.web = detail.web
    sky.home = detail.related.map(r => starPosition(atlas, r.id, r.galaxy))
    sky.spot = arrange(detail.related.map(r => r.score), detail.web)
    sky.colors = detail.related.map(r => fieldOf(atlas, r.galaxy).color)
    sky.born = sky.landed ? this.time : Infinity
    this.setLinks(detail)
  }

  private gather(sky: Constellation): void {
    sky.landed = true
    if (sky.born === Infinity) sky.born = this.time
  }

  /** 星の位置が届いたか細かくなったので、それまでの位置で決めた行き先と線を直す。 */
  private reseat(): void {
    const { atlas, seat, sky } = this
    this.placeLinks()
    if (sky) sky.home = sky.related.map(r => starPosition(atlas, r.id, r.galaxy))
    if (seat) {
      const now = starPosition(atlas, seat.star.id, seat.star.galaxy)
      const d = now.map((x, i) => x - seat.at[i]) as Vec3
      if (!d.some(x => x !== 0)) return
      seat.at = now
      if (sky) sky.center = now
      if (this.stopView) this.stopView.target = now
      this.rig.nudge(d)
    } else if (this.vague) {
      const { scene } = useStore.getState()
      if (scene.kind !== 'route' || this.unplaced(scene)) return
      this.vague = false
      this.rig.redirect(this.wholeRoute(scene), this.calm)
    }
  }

  private unplaced(sc: RouteScene): boolean {
    return sc.plan.options.some(o => o.stops.some(x => !isPlaced(this.atlas, x.id)))
  }

  private enterRoute(sc: RouteScene, prev: RouteScene | null): void {
    const stops = stopsOf(sc)
    this.stay = 0
    this.stopView = null
    const same = prev?.plan === sc.plan
    // 次の駅へ進むときだけ、光が線の上を渡っていく。
    this.hop = same && prev.pick === sc.pick && sc.at > 0 && sc.at === prev.at + 1
    if (sc.at < 0) {
      // 道を選び比べている間は、視点を動かさない。
      if (!same || prev.at >= 0) this.fly(this.wholeRoute(sc))
      this.vague = this.unplaced(sc)
      return
    }
    const here = stops[sc.at]
    const pos = starPosition(this.atlas, here.id, here.galaxy)
    this.seat = { star: here, at: pos }
    const g = this.atlas.galaxies[here.galaxy]
    const next = stops[Math.min(sc.at + 1, stops.length - 1)]
    const to = starPosition(this.atlas, next.id, next.galaxy)
    // 次の目的地が奥に見える向きから、その星を眺める。
    const yaw = next === here ? this.rig.view.yaw : Math.atan2(pos[1] - to[1], pos[0] - to[0]) + 0.35
    this.stopView = { target: pos, dist: Math.max(6, g.r * 1.1), yaw, pitch: 0.42 }
    this.setLinks(here)
    this.fly(this.stopView)
  }

  /** すべての道が収まる眺め。 */
  private wholeRoute(sc: RouteScene): Partial<View> {
    const pts = sc.plan.options.flatMap(o => o.stops.map(x => starPosition(this.atlas, x.id, x.galaxy)))
    const mid = [0, 1, 2].map(k => (Math.min(...pts.map(p => p[k])) + Math.max(...pts.map(p => p[k]))) / 2) as Vec3
    const r = Math.max(...pts.map(p => Math.hypot(p[0] - mid[0], p[1] - mid[1], p[2] - mid[2])))
    // 案内と入口に挟まれた、狭い方の幅に合わせる。
    const room = Math.min(1, (this.w - 2 * this.shiftGoal - (this.w < 900 ? 0 : 340)) / this.h)
    return { target: mid, dist: Math.max(40, (r * 2.7) / Math.max(0.45, room)), pitch: 0.85 }
  }

  private applyWeights(): void {
    const { scene, fields } = useStore.getState()
    const { galaxies, macros } = this.atlas
    const other = this.atlas.fields.length - 1
    const focus = scene.kind === 'galaxy' ? scene.gal : scene.kind === 'article' ? scene.article.galaxy : -1
    const onRoute = scene.kind === 'route' ? new Set(stopsOf(scene).map(s => s.galaxy)) : null
    this.stars.setWeights(i => {
      const m = galaxies[i].macro
      const f = m >= 0 ? macros[m].field : other
      let w = fields.size && !fields.has(f) ? 0.035 : 1
      if (scene.kind === 'article') w *= i === focus ? 0.3 : 0.2
      else if (scene.kind === 'galaxy' && i !== focus) w *= 0.42
      else if (onRoute) w *= onRoute.has(i) ? 0.85 : 0.34
      return w
    }, galaxies.length)
  }

  // ---- 実リンク -------------------------------------------------------------

  private clearLinks(): void {
    if (!this.links) return
    this.scene.remove(this.links)
    this.links.geometry.dispose()
    ;(this.links.material as THREE.Material).dispose()
    this.links = null
    this.linkOf = null
  }

  private setLinks(a: Article | Stop): void {
    this.clearLinks()
    const n = a.links.length
    if (!n) return
    this.linkCount = n
    const col = new Float32Array(n * 6)
    const c = new THREE.Color()
    a.links.forEach((id, i) => {
      const g = galaxyOf(this.atlas.galaxies, id)
      c.set(fieldOf(this.atlas, g).color)
      col.set([c.r * 0.5, c.g * 0.5, c.b * 0.5, c.r, c.g, c.b], i * 6)
    })
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 6), 3))
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3))
    this.links = new THREE.LineSegments(
      geo,
      new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: LINK_VERT,
        fragmentShader: LINK_FRAG,
        uniforms: { uAlpha: { value: 0 } },
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    )
    this.links.frustumCulled = false
    this.linkGain = 0
    this.linkOf = a
    this.placeLinks()
    this.scene.add(this.links)
  }

  /** リンクの両端を、いま分かっている星の位置に合わせる。 */
  private placeLinks(): void {
    const { atlas, links, linkOf } = this
    if (!links || !linkOf) return
    const pos = links.geometry.getAttribute('position') as THREE.BufferAttribute
    const from = starPosition(atlas, linkOf.id, linkOf.galaxy)
    linkOf.links.forEach((id, i) => {
      pos.set(from, i * 6)
      pos.set(starPosition(atlas, id), i * 6 + 3)
    })
    pos.needsUpdate = true
  }

  // ---- 細かい位置 -----------------------------------------------------------

  private refine(gals: number[]): void {
    this.atlas.refine?.(gals).catch(() => undefined) // 読めなければ、およその位置のまま
  }

  /** およその位置では画面上のずれが見えうるほど近い銀河を、細かくする。 */
  private refineNear(): void {
    const near: number[] = []
    this.atlas.galaxies.forEach((g, i) => {
      const p = this.project([g.x, g.y, g.z])
      if (p.depth <= -g.r) return
      const px = this.pxPer(Math.max(p.depth - g.r, 0.2)) // 銀河のいちばん手前で
      if (g.r * COARSE * px * this.dpr < BLUR) return
      const out = p.depth > g.r ? g.r * px + 50 : Infinity
      if (p.x > -out && p.x < this.w + out && p.y > -out && p.y < this.h + out) near.push(i)
    })
    if (near.length) this.refine(near)
  }

  // ---- 毎フレーム -----------------------------------------------------------

  private resize(): void {
    this.w = Math.max(1, this.root.clientWidth)
    this.h = Math.max(1, this.root.clientHeight)
    const cap = [1.5, 1.0, 0.75, 0.75][this.quality]
    this.dpr = Math.min(window.devicePixelRatio || 1, cap)
    this.renderer.setPixelRatio(this.dpr)
    this.renderer.setSize(this.w, this.h)
    this.glow.resize(Math.round(this.w * this.dpr), Math.round(this.h * this.dpr))
    const d2 = Math.min(window.devicePixelRatio || 1, 2)
    this.canvas2.width = Math.round(this.w * d2)
    this.canvas2.height = Math.round(this.h * d2)
    this.ctx.setTransform(d2, 0, 0, d2, 0, 0)
    this.stars.setFraction([1, 1, 0.6, 0.35][this.quality])
    this.wake()
  }

  /** 重い状態が続いたら 1 段ずつ画質を落とす(戻さない = 行き来でちらつかせない)。 */
  private watchSpeed(ms: number): void {
    if (this.time < 3) return
    this.seen++
    if (ms > 400 || document.hidden) return
    this.slow = ms > 38 ? this.slow + 1 : Math.max(0, this.slow - 2)
    if (this.slow > 50 && this.quality < 3) {
      this.quality++
      this.slow = 0
      this.seen = 0
      this.resize()
    }
  }

  /** 画質が合っているか見きわめている途中か(続けて描かないと、描く速さが分からない)。 */
  private get judging(): boolean {
    return this.quality < 3 && this.seen < (this.slow > 0 ? 300 : 60)
  }

  /** 星も含めて描き直す。 */
  private wake(): void {
    this.stale = true
    this.touch()
  }

  /** 文字と線を描き直す。 */
  private touch(): void {
    this.ink = true
    this.hurry()
  }

  /** 間を空けずに次のコマへ進む。 */
  private hurry(): void {
    if (!this.timer) return
    window.clearTimeout(this.timer)
    this.timer = 0
    this.raf = requestAnimationFrame(this.frame)
  }

  private readonly frame = (now: number): void => {
    const ms = Math.max(0, now - this.last)
    this.last = now
    if (this.steady) this.watchSpeed(ms)
    // コマ落ちしても旅の長さは変えない(極端な中断だけ切り詰める)。
    const dt = Math.min(0.25, ms / 1000)
    // 間を空けた後に始まる動きは、空けた時間の分だけ飛ばずに最初から見せる。
    this.tick(dt, now, this.resting ? Math.min(dt, 1 / 60) : dt)
    this.resting = !this.stale && !this.ink && !this.flowing() && !(this.aim && this.pointer)
    this.steady &&= !this.resting
    if (this.resting) {
      this.timer = window.setTimeout(() => {
        this.timer = 0
        this.raf = requestAnimationFrame(this.frame)
      }, this.pause())
    } else this.raf = requestAnimationFrame(this.frame)
  }

  /** 静止中に、次のコマまで空ける時間(ms)。 */
  private pause(): number {
    if (this.calm) return LOOK
    if (useStore.getState().started) return REST
    // 回転は、宇宙の端でも 1 回に動くのが半画素ほどになる間隔で描く。
    const edge = 0.45 * Math.min(this.h, this.w / 1.3) * this.dpr
    return Math.min(REST, 500 / (DRIFT * edge))
  }

  /** 航路の上を光や破線が流れているか(星は止まっているので、線だけを毎コマ描く)。 */
  private flowing(): boolean {
    const { scene } = useStore.getState()
    return !this.calm && scene.kind === 'route' && !scene.plan.yet && scene.at < stopsOf(scene).length - 1
  }

  /** 値を目標へなめらかに寄せる。差が near を切ったら着いたとみなし、それまでは描き続ける。 */
  private ease(from: number, to: number, rate: number, dt: number, near: number): number {
    const x = to + (from - to) * Math.exp(-dt * rate)
    if (Math.abs(x - to) < near) return to
    this.stale = true
    return x
  }

  /** 1 コマ分だけ時間を進め、要るものを描く。rest = 時計の進み、dt = 動きの進み。 */
  private tick(rest: number, now: number, dt: number): void {
    const stale = this.stale
    const ink = this.ink
    this.stale = this.judging
    this.ink = false
    this.time += rest
    this.play(useStore.getState(), rest) // 駅を移ることがあるので、描く状態はこの後に読む
    const s = useStore.getState()
    // 開始前の回転は、星を描く番のときに、前の番からの分をまとめて進める。
    const due = now >= this.starsDue
    if (!s.started && !this.calm) this.turn += rest * DRIFT
    const turning = this.turn > 0 && (due || stale)
    if (turning) {
      this.rig.drift(this.turn)
      this.turn = 0
    }
    this.rig.update(dt)
    if (!this.rig.settled) this.stale = true
    this.shift = this.ease(this.shift, this.shiftGoal, 4, dt, 0.05)
    // 導入の間は、題と検索欄に隠れないよう宇宙を上へ寄せる。
    // 狭い画面では案内が下に出るので、そのときも上へ寄せる。
    const up = !s.started ? 0.17 : this.w < 900 && s.scene.kind !== 'universe' ? 0.18 : 0
    this.rise = this.ease(this.rise, up, 3, dt, 1e-4)
    this.placeCamera()

    // 引くほど星が密に重なるので絞り、銀河ひとつを眺める距離では開く。
    const d = this.rig.view.dist
    const want = 14 - 10.4 * ramp(Math.log(d), 4.6, 6.6)
    this.gain = this.ease(this.gain, want, 3, dt, 0.01)
    const proj = (this.h * this.dpr) / (2 * Math.tan((FOV * Math.PI) / 360))
    if (this.stars.update(this.calm ? 0 : this.time, dt, proj, this.dpr, 1)) this.stale = true
    if (this.links) {
      this.linkGain = this.ease(this.linkGain, 1, 1.2, dt, 0.02)
      ;(this.links.material as THREE.RawShaderMaterial).uniforms.uAlpha.value =
        (this.linkGain * Math.min(0.2, 1.3 / Math.sqrt(this.linkCount))) / this.gain
    }
    if (this.time > this.boxDue) {
      this.boxDue = this.time + 0.4
      const boxes = this.occupied()
      if (boxes.join() !== this.boxes.join()) this.ink = true
      this.boxes = boxes
    }
    const moved = stale || this.stale || turning
    this.steady = moved || due
    if (this.steady) {
      this.starsDue = this.calm ? Infinity : now + this.pause() - 8 // 画面の更新の刻みに遅れない分だけ早める
      this.renderer.setRenderTarget(this.glow.target)
      this.renderer.clear()
      this.renderer.render(this.scene, this.camera)
      this.glow.present(this.gain)
    }
    if (this.steady || ink || this.ink || this.flowing()) this.drawOverlay(s, dt)
    // 飛行中に通り過ぎるだけの銀河は読まない(横移動を終え、寄り始めたら読む)。
    if (this.atlas.refine && now > this.fineDue && this.rig.progress >= 1) {
      this.fineDue = now + (moved ? 200 : 2000) // 静止中も、読めなかった分を頼み直すために見直す
      this.refineNear()
    }
    if (moved || ink) this.aim = true
    if (this.aim && this.pointer && !this.rig.flying && now > this.pickDue) {
      this.aim = false
      this.pickDue = now + 40
      this.setHover(this.pick(this.pointer.x, this.pointer.y, s))
    }
  }

  private placeCamera(): void {
    const v = this.rig.view
    const e = eyeOf(v)
    this.camera.position.set(...e)
    this.camera.lookAt(...v.target)
    this.camera.aspect = this.w / this.h
    this.camera.near = Math.max(0.01, v.dist * 0.002)
    this.camera.setViewOffset(this.w, this.h, this.shift, this.rise * this.h, this.w, this.h)
    this.camera.updateMatrixWorld()
  }

  /** 航路の自動再生: 立ち寄り先でひと息おいて次へ進む。 */
  private play(s: State, dt: number): void {
    if (s.scene.kind !== 'route' || !s.playing || this.rig.flying) return
    const v = this.stopView
    if (v && !this.near(v)) {
      this.fly(v) // 利用者が離れたあとに再開した。駅へ寄ってから数え始める。
      return
    }
    this.stay += dt
    if (this.stay < STAY_SECS) return
    this.stay = 0
    const { at } = s.scene
    if (at + 1 < stopsOf(s.scene).length) visitStop(at + 1, true)
    else useStore.setState({ playing: false })
  }

  private near(v: View): boolean {
    const now = this.rig.view
    const off = Math.hypot(...now.target.map((x, i) => x - v.target[i]))
    return off < v.dist * 0.05 && now.dist < v.dist * 1.6
  }

  private project(p: Vec3): Placed {
    this.vec.set(...p).applyMatrix4(this.camera.matrixWorldInverse)
    const depth = -this.vec.z
    this.vec.applyMatrix4(this.camera.projectionMatrix)
    return { x: ((this.vec.x + 1) * this.w) / 2, y: ((1 - this.vec.y) * this.h) / 2, depth }
  }

  private pxPer(depth: number): number {
    return this.h / (2 * Math.tan((FOV * Math.PI) / 360)) / Math.max(depth, 1e-3)
  }

  // ---- 文字・星座・航路 -----------------------------------------------------

  private drawOverlay(s: State, dt: number): void {
    const { ctx } = this
    ctx.clearRect(0, 0, this.w, this.h)
    if (s.bare && s.scene.kind === 'universe') return
    const labels: Label[] = []
    this.mapFade = this.ease(this.mapFade, s.scene.kind === 'article' ? 0 : 1, 3, dt, 0.005)
    if (s.scene.kind === 'route') this.drawRoute(s.scene, s, labels)
    else if (this.sky) this.drawSky(this.sky, s, labels)
    if (!s.bare) {
      this.drawTrail(s)
      if (this.mapFade > 0.02) this.mapLabels(s, labels)
    }
    this.drawHover(s)
    if (this.labels.paint(ctx, labels, dt, this.boxes)) this.ink = true
  }

  /** 画面の道具が占める領域(地図の文字を下に潜らせない)。 */
  private occupied(): number[][] {
    const o = this.root.getBoundingClientRect()
    return [...document.querySelectorAll('.panel, .entry, .legend, .tools, .trail, .caption, .welcome h1')].map(e => {
      const r = e.getBoundingClientRect()
      return [r.left - o.left, r.top - o.top, r.right - o.left, r.bottom - o.top]
    })
  }

  private mapLabels(s: State, out: Label[]): void {
    const { atlas } = this
    const dim = this.mapFade * (s.scene.kind === 'route' ? 0.5 : 1)
    const hiddenField = (f: number): boolean => s.fields.size > 0 && !s.fields.has(f)
    for (let i = 0; i < atlas.macros.length; i++) {
      const m = atlas.macros[i]
      if (hiddenField(m.field)) continue
      const p = this.project([m.x, m.y, m.z])
      if (p.depth <= 0) continue
      const px = m.r * this.pxPer(p.depth)
      // 銀河団の中へ入ったら、その名前は役目を終える。
      const a = ramp(px, 9, 20) * (1 - ramp(px, this.h * 0.55, this.h * 0.95))
      if (a < 0.12) continue
      out.push({
        key: `m${i}`, text: m.label, x: p.x, y: p.y, size: Math.min(27, 10.5 + px * 0.062),
        color: tint(this.fieldColor[m.field], 0.62), alpha: a * dim, rank: 5000 + px, weight: 600,
      })
    }
    for (let i = 0; i < atlas.galaxies.length; i++) {
      const g = atlas.galaxies[i]
      if (g.n < 2) continue
      const p = this.project([g.x, g.y, g.z])
      if (p.depth <= 0) continue
      const px = g.r * this.pxPer(p.depth)
      if (px < 15 || p.x < -200 || p.x > this.w + 200 || p.y < -80 || p.y > this.h + 80) continue
      const field = g.macro >= 0 ? atlas.macros[g.macro].field : atlas.fields.length - 1
      if (hiddenField(field)) continue
      const own = s.scene.kind === 'galaxy' && s.scene.gal === i
      const a = ramp(px, 15, 34) * (1 - ramp(px, this.h * 0.5, this.h * 0.9)) * (own ? 0 : 1)
      if (a > 0.12) {
        out.push({
          key: `g${i}`, text: g.label, x: p.x, y: p.y + Math.min(px * 0.62, 90) + 8,
          size: Math.min(17, 10.5 + px * 0.03), color: tint(this.fieldColor[field], 0.78),
          alpha: a * 0.92 * dim, rank: 1000 + px,
        })
      }
      if (px > this.h * 0.16) this.starLabels(i, px, out, dim)
    }
  }

  private starLabels(gal: number, px: number, out: Label[], dim: number): void {
    const names = this.titles.get(gal)
    if (!names) return
    const g = this.atlas.galaxies[gal]
    // 近づくほど、名の知れていない記事まで名札を出す。
    const count = Math.min(names.length, Math.round(10 + (px / this.h) ** 2 * 260), 1600)
    for (let k = 0; k < count; k++) {
      if (DATE.test(names[k]) || !isPlaced(this.atlas, g.start + k)) continue
      const p = this.project(starPosition(this.atlas, g.start + k, gal))
      if (p.depth <= 0 || p.x < 0 || p.x > this.w || p.y < 0 || p.y > this.h) continue
      const near = this.pxPer(p.depth)
      const a = ramp(near * 0.4 + (40 - k) * 0.5, 4, 16)
      if (a < 0.02) continue
      out.push({
        key: `s${g.start + k}`, text: names[k], x: p.x, y: p.y + 13,
        size: Math.min(15, 10.5 + near * 0.05), color: INK, alpha: a * 0.82 * dim,
        rank: 500 - k * 0.4 + Math.min(near, 200),
      })
    }
  }

  /** 星座の節の現在位置(本物の星の位置 → 星座の位置)。 */
  private nodeAt(sky: Constellation, i: number): Placed & { t: number } {
    const wait = this.calm ? 0 : i * 0.045
    const t = this.calm && this.time >= sky.born ? 1 : ramp(this.time - sky.born - wait, 0, 1.05)
    const e = 1 - (1 - t) ** 3
    const c = this.project(sky.center)
    const z = this.zoomScale(sky)
    // 横は案内の手前まで、縦は検索欄と下の道具の間に収める(題名の幅も見込む)。
    const rx = Math.max(90, Math.min(this.w / 2 - this.shift - 85, this.h * 0.6)) * z
    const ry = this.h * (this.w < 900 ? 0.17 : 0.35) * z
    const to = { x: c.x + sky.spot[i].x * rx, y: c.y - sky.spot[i].y * ry }
    if (e >= 1) return { ...to, depth: c.depth, t }
    const from = this.project(sky.home[i])
    if (from.depth <= 0) return { ...to, depth: c.depth, t }
    const fx = Math.min(this.w * 1.5, Math.max(-this.w * 0.5, from.x))
    const fy = Math.min(this.h * 1.5, Math.max(-this.h * 0.5, from.y))
    return { x: fx + (to.x - fx) * e, y: fy + (to.y - fy) * e, depth: c.depth, t }
  }

  /** 利用者がズームしたとき、星座も一緒に伸び縮みさせる。 */
  private zoomScale(sky: Constellation): number {
    const g = this.atlas.galaxies[sky.article.galaxy]
    const base = Math.min(26, Math.max(3.2, g.r * 0.5))
    return Math.min(2.2, Math.max(0.12, (base / this.rig.view.dist) ** 0.8))
  }

  private drawSky(sky: Constellation, s: State, labels: Label[]): void {
    const { ctx } = this
    const c = this.project(sky.center)
    if (c.depth <= 0) return
    const own = fieldOf(this.atlas, sky.article.galaxy).color
    const nodes = sky.spot.map((_, i) => this.nodeAt(sky, i))
    if (this.time >= sky.born && nodes.some(p => p.t < 1)) this.ink = true
    const hot = s.hover?.kind === 'node' ? s.hover.index : -1
    ctx.lineCap = 'round'
    for (const [a, b] of sky.web) {
      const t = Math.min(nodes[a].t, nodes[b].t)
      const lit = hot === a || hot === b
      if (t <= 0.5) continue
      line(ctx, nodes[a], nodes[b], lit ? INK : '#9fb2e8', (t - 0.5) * 2 * (lit ? 0.6 : 0.16), lit ? 1.3 : 0.9, 9)
    }
    nodes.forEach((p, i) => {
      if (p.t <= 0) return
      const strong = sky.related[i].link === 'both'
      line(ctx, c, p, sky.colors[i], p.t * (i === hot ? 0.95 : strong ? 0.5 : 0.28), i === hot ? 2.2 : strong ? 1.5 : 1, 13)
    })
    const pulse = this.calm ? 0 : Math.sin(this.time * 1.6) * 1.2
    spark(ctx, c.x, c.y, 7.5, own, 1)
    ring(ctx, c.x, c.y, 15 + pulse, INK, 0.6)
    if (sky.article.title) labels.push({ key: 'sky-c', text: sky.article.title, x: c.x, y: c.y + 33, size: 21, color: '#ffffff', alpha: 1, rank: 1e6, weight: 600 })
    nodes.forEach((p, i) => {
      if (p.t <= 0) return
      const r = sky.related[i]
      spark(ctx, p.x, p.y, (i === hot ? 5.6 : 3.4 + r.score * 1.8), sky.colors[i], p.t)
      if (i === hot) ring(ctx, p.x, p.y, 12, INK, 0.7)
      labels.push({
        key: `n${sky.article.id}-${r.id}`, text: r.title.length > 22 ? `${r.title.slice(0, 21)}…` : r.title,
        x: p.x, y: p.y + 18, size: 13 + r.score * 2.5, color: i === hot ? '#ffffff' : tint(sky.colors[i], 0.8),
        alpha: p.t, rank: 9e5 - i + (i === hot ? 1e4 : 0),
      })
    })
  }

  private drawRoute(sc: RouteScene, s: State, labels: Label[]): void {
    const { ctx } = this
    const { at } = sc
    if (sc.plan.yet) {
      this.markStops(stopsOf(sc), this.placeStops(stopsOf(sc)), -1, labels)
      return
    }
    // 選ばなかった道は、出発前だけ薄く見せる。指している道は明るくする。
    if (at < 0) {
      sc.plan.options.forEach((o, k) => {
        if (k === sc.pick) return
        const lit = s.preview === k
        const pts = this.placeStops(o.stops)
        for (let i = 1; i < pts.length; i++) this.arc(pts[i - 1], pts[i], lit ? '#ffffff' : '#8fb4ff', lit ? 0.85 : 0.2, lit ? 1.8 : 1.1)
        if (lit) this.markStops(o.stops, pts, -1, labels)
      })
    }
    const stops = stopsOf(sc)
    const pts = this.placeStops(stops)
    const faint = at < 0 && s.preview !== null && s.preview !== sc.pick ? 0.35 : 1
    const reach = this.hop && at > 0 && this.rig.flying ? this.rig.progress : 1
    for (let i = 1; i < pts.length; i++) {
      const done = i < at ? 1 : i === at ? reach : 0
      if (done < 1) this.arc(pts[i - 1], pts[i], '#8fb4ff', 0.6 * faint, 1.7, done, 1, true)
      if (done > 0) this.arc(pts[i - 1], pts[i], '#ffe7b0', 0.95, 2.4, 0, done)
    }
    this.markStops(stops, pts, at, labels)
    if (reach < 1) {
      const p = this.project(onArc(pts[at - 1], pts[at], reach))
      if (p.depth > 0) spark(ctx, p.x, p.y, 8, '#ffe7b0', 1)
    } else if (at < 0 && !this.calm) {
      // 出発前: 小さな光が道をなぞり、進む向きを示す。
      const t = (this.time * 0.55) % (pts.length - 1 + 0.8)
      const i = Math.floor(t)
      if (i < pts.length - 1) {
        const p = this.project(onArc(pts[i], pts[i + 1], t - i))
        if (p.depth > 0) spark(ctx, p.x, p.y, 4.5, '#ffe7b0', 0.95 * faint)
      }
    }
  }

  private placeStops(stops: Stop[]): Vec3[] {
    return stops.map(x => starPosition(this.atlas, x.id, x.galaxy))
  }

  private markStops(stops: Stop[], pts: Vec3[], at: number, labels: Label[]): void {
    stops.forEach((x, i) => {
      const p = this.project(pts[i])
      if (p.depth <= 0) return
      const here = i === at
      const hot = useStore.getState().hover
      spark(this.ctx, p.x, p.y, here ? 7 : 4.6, fieldOf(this.atlas, x.galaxy).color, 1)
      if (here) ring(this.ctx, p.x, p.y, 15 + (this.calm ? 0 : Math.sin(this.time * 1.6) * 1.2), INK, 0.7)
      else if (hot?.kind === 'stop' && hot.index === i) ring(this.ctx, p.x, p.y, 11, INK, 0.8)
      labels.push({
        key: `r-${x.id}`, text: x.title, x: p.x, y: p.y + (here ? 34 : 21), size: here ? 21 : 15,
        color: here ? '#ffffff' : '#dbe5ff', alpha: 1, rank: 1e6 - Math.abs(i - Math.max(at, 0)), weight: 600,
      })
    })
  }

  /** 2 つの星を結ぶ弧の、t0 から t1 まで。 */
  private arc(a: Vec3, b: Vec3, color: string, alpha: number, width: number, t0 = 0, t1 = 1, dashed = false): void {
    const { ctx } = this
    ctx.beginPath()
    let pen = false
    for (let k = 0; k <= 64; k++) {
      const p = this.project(onArc(a, b, t0 + ((t1 - t0) * k) / 64))
      if (p.depth <= 0.05) {
        pen = false
        continue
      }
      if (pen) ctx.lineTo(p.x, p.y)
      else ctx.moveTo(p.x, p.y)
      pen = true
    }
    ctx.strokeStyle = color
    ctx.lineCap = 'round'
    ctx.globalAlpha = alpha * 0.2
    ctx.lineWidth = width * 4.5
    ctx.stroke()
    ctx.globalAlpha = alpha
    ctx.lineWidth = width
    if (dashed) {
      ctx.setLineDash([2, 9])
      ctx.lineDashOffset = this.calm ? 0 : -this.time * 14
    }
    ctx.stroke()
    ctx.setLineDash([])
    ctx.globalAlpha = 1
  }

  /** これまでの足あとを、宇宙と銀河の眺めに細い線で残す。 */
  private drawTrail(s: State): void {
    if ((s.scene.kind !== 'universe' && s.scene.kind !== 'galaxy') || s.trail.length === 0) return
    const pts = s.trail.map(t => starPosition(this.atlas, t.id, t.galaxy))
    for (let i = 1; i < pts.length; i++) this.arc(pts[i - 1], pts[i], '#ffd9a0', 0.42, 1.1)
    for (const q of pts) {
      const p = this.project(q)
      if (p.depth > 0) spark(this.ctx, p.x, p.y, 2.6, '#ffe7b0', 0.9)
    }
  }

  private drawHover(s: State): void {
    const h = s.hover
    if (!h || h.kind === 'node' || h.kind === 'stop') return
    const g = this.atlas.galaxies[h.gal]
    if (h.kind === 'star') {
      const p = this.project(starPosition(this.atlas, h.id, h.gal))
      ring(this.ctx, p.x, p.y, 9, INK, 0.85)
      return
    }
    const p = this.project([g.x, g.y, g.z])
    if (p.depth > 0) ring(this.ctx, p.x, p.y, g.r * this.pxPer(p.depth) + 4, INK, 0.28)
  }

  // ---- 入力 -----------------------------------------------------------------

  private setHover(h: Hover | null): void {
    const cur = useStore.getState().hover
    if (!h && !cur) return
    if (h && cur && sameHover(h, cur)) return
    useStore.setState({ hover: h })
    this.root.style.cursor = h ? 'pointer' : 'grab'
  }

  private pick(x: number, y: number, s: State): Hover | null {
    const { atlas } = this
    if (this.sky) {
      let best = -1
      let bd = 26
      for (let i = 0; i < this.sky.spot.length; i++) {
        const p = this.nodeAt(this.sky, i)
        // 題名も含めて当たりとみなす。
        const d = Math.min(Math.hypot(p.x - x, p.y - y), Math.hypot((p.x - x) * 0.35, (p.y + 18 - y) * 1.5))
        if (p.t > 0.9 && d < bd) [best, bd] = [i, d]
      }
      return best >= 0 ? { kind: 'node', index: best, x, y } : null
    }
    if (s.scene.kind === 'route') {
      if (s.scene.plan.yet) return null
      let best = -1
      let bd = 26
      stopsOf(s.scene).forEach((stop, i) => {
        const p = this.project(starPosition(atlas, stop.id, stop.galaxy))
        const d = Math.min(Math.hypot(p.x - x, p.y - y), Math.hypot((p.x - x) * 0.35, (p.y + 16 - y) * 1.5))
        if (p.depth > 0 && d < bd) [best, bd] = [i, d]
      })
      return best >= 0 ? { kind: 'stop', index: best, x, y } : null
    }
    let galaxy = -1
    let gd = Infinity
    const near: { i: number; depth: number }[] = []
    for (let i = 0; i < atlas.galaxies.length; i++) {
      const g = atlas.galaxies[i]
      const p = this.project([g.x, g.y, g.z])
      if (p.depth <= -g.r) continue
      const px = g.r * this.pxPer(Math.max(p.depth, g.r * 0.4))
      const d = Math.hypot(p.x - x, p.y - y)
      if (d > Math.max(px, 7)) continue
      if (px > this.h * 0.09) near.push({ i, depth: p.depth })
      const rel = d / Math.max(px, 7) + p.depth / 1e5
      if (g.n > 1 && px > 4 && px < this.h * 0.6 && rel < gd) [galaxy, gd] = [i, rel]
    }
    near.sort((a, b) => a.depth - b.depth)
    let star = -1
    let sg = -1
    let bd = Infinity
    for (const { i } of near.slice(0, 6)) {
      const g = atlas.galaxies[i]
      for (let k = 0; k < g.n; k++) {
        if (!isPlaced(atlas, g.start + k)) continue
        const p = this.project(starPosition(atlas, g.start + k, i))
        if (p.depth <= 0) continue
        const d = Math.hypot(p.x - x, p.y - y)
        if (d > 13) continue
        // 近い星を優先しつつ、重なっていれば有名な記事を選ぶ。
        const c = d - atlas.mag[g.start + k] * 0.035
        if (c < bd) [star, sg, bd] = [g.start + k, i, c]
      }
    }
    if (star >= 0) {
      const title = this.titles.get(sg)?.[star - atlas.galaxies[sg].start] ?? null
      return { kind: 'star', id: star, gal: sg, title, x, y }
    }
    return galaxy >= 0 ? { kind: 'galaxy', gal: galaxy, x, y } : null
  }

  /** 開いている記事の星と、その下の題名の上か。 */
  private onCenter(sky: Constellation, x: number, y: number): boolean {
    const c = this.project(sky.center)
    this.ctx.font = `600 21px ${getComputedStyle(this.root).fontFamily}`
    const half = this.ctx.measureText(sky.article.title).width / 2
    return Math.hypot(c.x - x, c.y - y) < 24 || (Math.abs(c.x - x) < half + 6 && Math.abs(c.y + 27 - y) < 18)
  }

  private click(x: number, y: number): void {
    const s = useStore.getState()
    const h = this.pick(x, y, s)
    const now = performance.now()
    const twice = now - this.clicked < 400
    this.clicked = now
    if (!h) {
      // 何もない所を押したら記事の選択を外す(星をダブルクリックした 2 回目は除く)。
      if (this.sky && !twice && !this.onCenter(this.sky, x, y)) deselect()
      return
    }
    if (h.kind === 'stop') visitStop(h.index)
    else if (h.kind === 'node' && this.sky) void choose(this.sky.related[h.index])
    else if (h.kind === 'star') void choose(h.title ? { id: h.id, title: h.title, galaxy: h.gal } : h.id)
    else if (h.kind === 'galaxy') openGalaxy(h.gal)
  }

  private bindInput(): void {
    const el = this.canvas2
    const opt = { signal: this.abort.signal }
    const at = (e: MouseEvent): { x: number; y: number } => {
      const r = el.getBoundingClientRect()
      return { x: e.clientX - r.left, y: e.clientY - r.top }
    }
    const perPx = (): number => (2 * Math.tan((FOV * Math.PI) / 360)) / this.h
    // 利用者が視点を動かしたら自動再生は止める(勝手に視点を戻さない)。
    const begin = (): void => {
      useStore.setState({ started: true, playing: false })
      // 飛んでいる途中で触れられたら、到着を待たずに星座を集める。
      if (this.sky) this.gather(this.sky)
      this.wake()
    }
    el.addEventListener('pointerdown', e => {
      el.setPointerCapture(e.pointerId)
      this.touches.set(e.pointerId, at(e))
      if (this.touches.size === 1) this.moved = 0
      this.pinch = 0
    }, opt)
    el.addEventListener('pointermove', e => {
      const p = at(e)
      const prev = this.touches.get(e.pointerId)
      if (!prev) {
        this.pointer = e.pointerType === 'touch' ? null : p
        this.aim = true
        this.hurry()
        return
      }
      this.touches.set(e.pointerId, p)
      const dx = p.x - prev.x
      const dy = p.y - prev.y
      this.moved += Math.abs(dx) + Math.abs(dy)
      if (this.moved < 5) return
      this.pointer = null
      this.setHover(null)
      if (this.touches.size >= 2) {
        const [a, b] = [...this.touches.values()]
        const d = Math.hypot(a.x - b.x, a.y - b.y)
        if (this.pinch > 0) this.rig.zoom(this.pinch / Math.max(d, 1))
        this.pinch = d
        this.rig.pan(dx / 2, dy / 2, perPx())
      } else if (e.shiftKey || e.buttons & 6) this.rig.pan(dx, dy, perPx())
      else this.rig.rotate(dx, dy)
      begin()
    }, opt)
    const end = (e: PointerEvent): void => {
      if (!this.touches.delete(e.pointerId)) return
      this.pinch = 0
      if (e.type === 'pointerup' && this.moved < 5 && e.button === 0 && this.touches.size === 0) {
        this.click(at(e).x, at(e).y)
      }
    }
    el.addEventListener('pointerup', end, opt)
    el.addEventListener('pointercancel', end, opt)
    el.addEventListener('pointerleave', () => {
      this.pointer = null
      this.setHover(null)
    }, opt)
    el.addEventListener('contextmenu', e => e.preventDefault(), opt)
    el.addEventListener('wheel', e => {
      e.preventDefault()
      const p = at(e)
      const step = Math.min(120, Math.max(-120, e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY))
      const k = perPx()
      // 記事を開いている間は、その星を中心に保ったまま寄り引きする。
      const lock = useStore.getState().scene.kind === 'article'
      const cx = this.w / 2 - this.shift
      this.rig.zoom(Math.exp(step * 0.0021), lock ? 0 : (p.x - cx) * k, lock ? 0 : -(p.y - this.h / 2) * k)
      begin()
    }, { ...opt, passive: false })
    window.addEventListener('keydown', e => {
      if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return
      const move: Record<string, [number, number]> = {
        ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40],
      }
      const { scene } = useStore.getState()
      if (e.key === 'Escape') stepBack()
      else if (scene.kind === 'route' && e.key === 'ArrowRight') visitStop(scene.at + 1)
      else if (scene.kind === 'route' && e.key === 'ArrowLeft') visitStop(scene.at - 1)
      else if (e.key === '+' || e.key === ';') this.rig.zoom(0.8)
      else if (e.key === '-') this.rig.zoom(1.25)
      else if (move[e.key] && document.activeElement === document.body) this.rig.rotate(...move[e.key])
      this.wake()
    }, opt)
    // 裏に回っている間に、ブラウザが描いた内容を捨てることがある。
    document.addEventListener('visibilitychange', () => this.wake(), opt)
    this.renderer.domElement.addEventListener('webglcontextrestored', () => this.wake(), opt)
  }
}

const sameHover = (a: Hover, b: Hover): boolean =>
  Object.entries({ ...a, ...b }).every(([k, v]) => (a as unknown as Record<string, unknown>)[k] === v)

// ---- 描画の小道具 -----------------------------------------------------------

/** 2 つの星を結ぶ、少し持ち上がった弧の上の点(t = 0〜1)。 */
function onArc(a: Vec3, b: Vec3, t: number): Vec3 {
  const lift = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * 0.13
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t + lift * 4 * t * (1 - t),
  ]
}

function ramp(x: number, a: number, b: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** 分野の色を白へ寄せた文字色。 */
function tint(hex: string, white: number): string {
  const n = parseInt(hex.slice(1), 16)
  const f = (v: number): number => Math.round(v + (255 - v) * white)
  return `rgb(${f(n >> 16)},${f((n >> 8) & 255)},${f(n & 255)})`
}

/** 両端の星に触れない線(星座図の線のように、端を空ける)。 */
function line(
  ctx: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number },
  color: string, alpha: number, width: number, gap: number,
): void {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const d = Math.hypot(dx, dy)
  if (d < gap * 2.2) return
  const k = gap / d
  ctx.globalAlpha = alpha
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.beginPath()
  ctx.moveTo(a.x + dx * k, a.y + dy * k)
  ctx.lineTo(b.x - dx * k, b.y - dy * k)
  ctx.stroke()
  ctx.globalAlpha = 1
}

function ring(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, alpha: number): void {
  ctx.globalAlpha = alpha
  ctx.strokeStyle = color
  ctx.lineWidth = 1.1
  ctx.beginPath()
  ctx.arc(x, y, r, 0, Math.PI * 2)
  ctx.stroke()
  ctx.globalAlpha = 1
}

const sprites = new Map<string, HTMLCanvasElement>()

/** 光る点(色ごとに一度だけ作った画像を伸縮して使う)。 */
function spark(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, alpha: number): void {
  let c = sprites.get(color)
  if (!c) {
    c = document.createElement('canvas')
    c.width = c.height = 64
    const g = c.getContext('2d') as CanvasRenderingContext2D
    const f = g.createRadialGradient(32, 32, 0, 32, 32, 32)
    f.addColorStop(0, '#ffffff')
    f.addColorStop(0.2, tint(color, 0.75))
    f.addColorStop(0.32, `${color}99`)
    f.addColorStop(0.6, `${color}26`)
    f.addColorStop(1, `${color}00`)
    g.fillStyle = f
    g.fillRect(0, 0, 64, 64)
    sprites.set(color, c)
  }
  ctx.globalAlpha = alpha
  const d = r * 3.4
  ctx.drawImage(c, x - d, y - d, d * 2, d * 2)
  ctx.globalAlpha = 1
}
