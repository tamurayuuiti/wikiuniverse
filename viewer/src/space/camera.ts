// src/space/camera.ts
// 透視カメラ: 視点から行列を作り、世界の点を画面へ写す。
//
// 注意:
// - 行列は列優先(WebGL の並び)。計算は倍精度で行い、GPU へ渡すときだけ単精度にする。
// - DOM にも WebGL にも依存しない(計算だけなので単体テストできる)。

import type { Vec3 } from '@/data/atlas'

export interface Placed {
  x: number
  y: number
  depth: number
}

/** 見えるかを確かめる球。 */
export interface Ball {
  x: number
  y: number
  z: number
  r: number
}

export class Camera {
  /** 世界 → カメラ。 */
  readonly view = new Array<number>(16).fill(0)
  /** カメラ → 画面(−1〜1)。 */
  readonly proj = new Array<number>(16).fill(0)
  private readonly slope: number
  private w = 1
  private h = 1

  /** fov は縦の画角(度)。 */
  constructor(fov: number) {
    this.slope = Math.tan((fov * Math.PI) / 360)
  }

  /** 眺めを決める。(dx, dy) = 画面の中央を右と下へずらす量(px)。宇宙の上方向は +z。 */
  place(eye: Vec3, target: Vec3, w: number, h: number, dx: number, dy: number, near: number, far: number): void {
    this.w = w
    this.h = h
    const unit = (a: Vec3): Vec3 => {
      const d = Math.hypot(...a)
      return [a[0] / d, a[1] / d, a[2] / d]
    }
    const b = unit([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]])
    const r = unit([-b[1], b[0], 0])
    const u: Vec3 = [-b[2] * r[1], b[2] * r[0], b[0] * r[1] - b[1] * r[0]]
    const back = (a: Vec3): number => -(a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2])
    const v = this.view
    for (let i = 0; i < 3; i++) {
      v[i * 4] = r[i]
      v[i * 4 + 1] = u[i]
      v[i * 4 + 2] = b[i]
    }
    v[12] = back(r)
    v[13] = back(u)
    v[14] = back(b)
    v[15] = 1
    const p = this.proj
    p[0] = h / (w * this.slope)
    p[5] = 1 / this.slope
    p[8] = (2 * dx) / w
    p[9] = (-2 * dy) / h
    p[10] = (far + near) / (near - far)
    p[11] = -1
    p[14] = (2 * far * near) / (near - far)
  }

  /** 画面の位置(px)と奥行き。depth が 0 以下なら、カメラより後ろにある。 */
  project(x: number, y: number, z: number): Placed {
    const { view: v, proj: p } = this
    const cx = v[0] * x + v[4] * y + v[8] * z + v[12]
    const cy = v[1] * x + v[5] * y + v[9] * z + v[13]
    const depth = -(v[2] * x + v[6] * y + v[10] * z + v[14])
    return {
      x: (((p[0] * cx) / depth - p[8] + 1) * this.w) / 2,
      y: ((1 - (p[5] * cy) / depth + p[9]) * this.h) / 2,
      depth,
    }
  }

  /** 画面(縁から margin px 外まで)に掛かるかもしれない球か。掛かる球を見落とすことはない。 */
  sees(b: Ball, margin: number): boolean {
    const { view: v, proj: p } = this
    const depth = -(v[2] * b.x + v[6] * b.y + v[10] * b.z + v[14])
    if (depth < -b.r) return false
    const cx = p[0] * (v[0] * b.x + v[4] * b.y + v[8] * b.z + v[12])
    const cy = p[5] * (v[1] * b.x + v[5] * b.y + v[9] * b.z + v[13])
    const mx = 1 + (2 * margin) / this.w
    const my = 1 + (2 * margin) / this.h
    // 縁の 4 面それぞれの内側にあるか(面の傾きの分だけ半径を伸ばして比べる)。
    const inside = (c: number, k: number, slope: number): boolean => c + k * depth >= -b.r * Math.hypot(slope, k)
    return inside(cx, mx - p[8], p[0]) && inside(-cx, mx + p[8], p[0])
      && inside(cy, my - p[9], p[5]) && inside(-cy, my + p[9], p[5])
  }
}
