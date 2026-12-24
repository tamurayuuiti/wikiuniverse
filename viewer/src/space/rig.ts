// src/space/rig.ts
// カメラの台: 注視点・距離・向きで表す視点と、その間の飛行。
//
// 責務:
// - 回転 / 平行移動 / カーソルへ寄るズームの入力を、慣性つきで視点へ反映する
// - 2 つの視点を結ぶ飛行(遠い目的地へは、いったん引いてから寄る)
// - 飛行の途中での行き先の変更(速さを途切れさせずに、新しい飛行へ乗り移る)
//
// 注意:
// - 宇宙の上方向は +z。
// - 距離は対数で補間する。銀河団の外から星の間近まで 5 桁を一定の体感で動くため。
// - DOM にも WebGL にも依存しない(計算だけなので単体テストできる)。

import type { Vec3 } from '@/data/atlas'

export interface View {
  target: Vec3
  dist: number
  yaw: number
  pitch: number
}

export const LIMIT = { min: 0.25, max: 5200, pitch: 1.5 } as const

const NEAR = 2e-5
/** 途中で行き先が変わったとき、新しい飛行へ乗り移る時間(秒)。 */
const SWITCH = 0.7

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x))
const ease = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)

export function eyeOf(v: View): Vec3 {
  const c = Math.cos(v.pitch)
  return [
    v.target[0] + v.dist * c * Math.cos(v.yaw),
    v.target[1] + v.dist * c * Math.sin(v.yaw),
    v.target[2] + v.dist * Math.sin(v.pitch),
  ]
}

/** 画面の右・上に当たる世界の方向。 */
export function screenAxes(v: View): { right: Vec3; up: Vec3 } {
  const sy = Math.sin(v.yaw)
  const cy = Math.cos(v.yaw)
  const sp = Math.sin(v.pitch)
  return { right: [-sy, cy, 0], up: [-sp * cy, -sp * sy, Math.cos(v.pitch)] }
}

function gap(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** 画面では見分けられないほど近い視点か(1 画素の数十分の一)。 */
function close(a: View, b: View): boolean {
  return gap(a.target, b.target) < b.dist * NEAR && Math.abs(Math.log(a.dist / b.dist)) < NEAR
    && Math.abs(a.yaw - b.yaw) < NEAR && Math.abs(a.pitch - b.pitch) < NEAR
}

const same = (a: View, b: View): boolean =>
  a.dist === b.dist && a.yaw === b.yaw && a.pitch === b.pitch && a.target.every((x, i) => x === b.target[i])

export interface Flight {
  from: View
  to: View
  secs: number
  /** 途中でどれだけ引くか(対数距離への加算)。 */
  lift: number
}

export function planFlight(from: View, to: View): Flight {
  const turn = Math.atan2(Math.sin(to.yaw - from.yaw), Math.cos(to.yaw - from.yaw))
  const d = gap(from.target, to.target)
  const mid = Math.sqrt(from.dist * to.dist)
  const lift = Math.max(0, Math.log((d * 0.75) / mid))
  const span = Math.abs(Math.log(to.dist / from.dist)) + lift * 2
  return {
    from,
    to: { ...to, yaw: from.yaw + turn },
    secs: clamp(0.9 + 0.3 * span, 1.0, 3.6),
    lift,
  }
}

/** 飛行時間の割合 t で、目的地までの横移動をどこまで終えているか。 */
const travel = (t: number): number => ease(clamp((t - 0.12) / 0.66, 0, 1))

export function flightAt(f: Flight, t: number): View {
  if (t >= 1) return f.to
  const e = ease(clamp(t, 0, 1))
  const mix = (a: number, b: number): number => a + (b - a) * e
  // 引いている間に横へ移動し、寄るときには目的地が画面の中央にある。
  const w = f.lift > 0 ? travel(t) : e
  const [a, b] = [f.from.target, f.to.target]
  return {
    target: [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w],
    dist: Math.exp(mix(Math.log(f.from.dist), Math.log(f.to.dist)) + f.lift * Math.sin(Math.PI * e)),
    yaw: mix(f.from.yaw, f.to.yaw),
    pitch: mix(f.from.pitch, f.to.pitch),
  }
}

const between = (a: View, b: View, k: number): View => ({
  target: a.target.map((x, i) => x + (b.target[i] - x) * k) as Vec3,
  dist: Math.exp(Math.log(a.dist) + Math.log(b.dist / a.dist) * k),
  yaw: a.yaw + (b.yaw - a.yaw) * k,
  pitch: a.pitch + (b.pitch - a.pitch) * k,
})

/** 進行中の飛行。old = 乗り移る前の飛行(乗り移り終えるまで、並べて進めて混ぜる)。 */
class Leg {
  readonly plan: Flight
  t: number
  private old: Leg | null
  private mixed = 0

  constructor(plan: Flight, t = 0, old: Leg | null = null) {
    this.plan = plan
    this.t = t
    this.old = old
  }

  /** 残りの時間(秒)。 */
  get rest(): number {
    return (1 - this.t) * this.plan.secs
  }

  step(dt: number): View {
    this.t += dt / this.plan.secs
    const v = flightAt(this.plan, this.t)
    if (!this.old) return v
    this.mixed += dt / SWITCH
    if (this.mixed >= 1) {
      this.old = null
      return v
    }
    return between(this.old.step(dt), v, ease(this.mixed))
  }
}

export class Rig {
  view: View
  private goal: View
  private flight: Leg | null = null
  /** 着いてから加える、注視点のわずかなずれ。 */
  private late: Vec3 | null = null
  private onArrive: (() => void) | null = null

  constructor(v: View) {
    this.view = { ...v }
    this.goal = { ...v }
  }

  get flying(): boolean {
    return this.flight !== null
  }

  /** 視点が止まっているか。 */
  get settled(): boolean {
    return !this.flight && same(this.view, this.goal)
  }

  /** 飛行の横移動の進み具合(飛んでいなければ 1)。 */
  get progress(): number {
    return this.flight ? travel(this.flight.t) : 1
  }

  flyTo(to: Partial<View>, onArrive?: () => void, instant = false): void {
    const dest = { ...this.view, ...to }
    this.onArrive = onArrive ?? null
    if (instant) {
      this.flight = null
      this.view = dest
      this.goal = { ...dest }
      this.arrive()
      return
    }
    this.flight = new Leg(planFlight(this.view, dest), 0, this.flight)
    this.late = null
  }

  /** 飛行の途中なら、残りの時間で新しい行き先へ着くようにする。間に合わなければ、改めて飛ぶ。 */
  redirect(to: Partial<View>, instant = false): void {
    const f = this.flight
    if (!f || f.rest < SWITCH) {
      this.flyTo(to, this.onArrive ?? undefined, instant)
      return
    }
    this.flight = new Leg(planFlight(f.plan.from, { ...f.plan.to, ...to }), f.t, f)
    if (this.flight.rest < SWITCH) this.flight = new Leg(planFlight(this.view, { ...f.plan.to, ...to }), 0, f)
  }

  /** 見ている星の位置が d だけ直ったので、注視点も合わせる(到着の時刻は変えない)。 */
  nudge(d: Vec3): void {
    const add = (v: Vec3): Vec3 => v.map((x, i) => x + d[i]) as Vec3
    const f = this.flight
    if (!f) this.goal = { ...this.goal, target: add(this.goal.target) }
    else if (f.rest < SWITCH) this.late = add(this.late ?? [0, 0, 0])
    else this.flight = new Leg({ ...f.plan, to: { ...f.plan.to, target: add(f.plan.to.target) } }, f.t, f)
  }

  /** 利用者が触れたら飛行を止め、その場から操作できるようにする。 */
  private grab(): void {
    if (!this.flight) return
    this.flight = null
    this.onArrive = null
    this.goal = { ...this.view }
  }

  rotate(dx: number, dy: number): void {
    this.grab()
    this.goal.yaw -= dx * 0.005
    this.goal.pitch = clamp(this.goal.pitch + dy * 0.005, -LIMIT.pitch, LIMIT.pitch)
  }

  pan(dx: number, dy: number, worldPerPx: number): void {
    this.grab()
    const { right, up } = screenAxes(this.goal)
    const k = worldPerPx * this.goal.dist
    this.goal.target = this.goal.target.map(
      (x, i) => x - (right[i] * dx - up[i] * dy) * k,
    ) as Vec3
  }

  /** (ox, oy) = 画面中央からカーソルまでの世界距離(注視面上、距離 1 あたり)。 */
  zoom(factor: number, ox = 0, oy = 0): void {
    this.grab()
    const before = this.goal.dist
    const after = clamp(before * factor, LIMIT.min, LIMIT.max)
    const { right, up } = screenAxes(this.goal)
    const k = before - after
    this.goal.dist = after
    this.goal.target = this.goal.target.map(
      (x, i) => x + (right[i] * ox + up[i] * oy) * k,
    ) as Vec3
  }

  /** 向きをすぐに変える(慣性をつけない)。 */
  drift(rad: number): void {
    if (this.flight) return
    this.goal.yaw += rad
    this.view = { ...this.view, yaw: this.view.yaw + rad }
  }

  update(dt: number): void {
    if (this.flight) {
      this.view = this.flight.step(dt)
      if (this.flight.t >= 1) {
        this.flight = null
        this.goal = { ...this.view }
        if (this.late) this.nudge(this.late)
        this.late = null
        this.arrive()
      }
      return
    }
    const v = this.view
    const g = this.goal
    if (close(v, g)) {
      this.view = { ...g }
      return
    }
    const k = 1 - Math.exp(-dt * 11)
    this.view = {
      target: v.target.map((x, i) => x + (g.target[i] - x) * k) as Vec3,
      dist: Math.exp(Math.log(v.dist) + Math.log(g.dist / v.dist) * k),
      yaw: v.yaw + (g.yaw - v.yaw) * k,
      pitch: v.pitch + (g.pitch - v.pitch) * k,
    }
  }

  private arrive(): void {
    const f = this.onArrive
    this.onArrive = null
    f?.()
  }
}
