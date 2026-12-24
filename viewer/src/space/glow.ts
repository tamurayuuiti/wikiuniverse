// src/space/glow.ts
// 光の現像: 足し合わせた星の光を、白飛びさせずに画面の色へ直す。
//
// 責務:
// - 高輝度の描画先(半精度浮動小数)、にじみ(bloom)、明るさの圧縮
//
// 注意:
// - 圧縮は天体写真と同じ asinh 曲線を「明るさ」にだけ掛け、色の比は保つ。
//   何万もの星が重なる場所も、白い塊にならず分野の色のまま見える。
// - にじみは 1/4 と 1/16 の解像度で作る(内蔵 GPU でも負担にならない)。

import { Program, allowHalfFloat } from './gl'
import type { GL } from './gl'

const QUAD = /* glsl */ `
out vec2 vUv;
void main() {
  // 画面を覆う 1 枚の三角形(頂点データは要らない)。
  vUv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0;
  gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
}`

// 1/4 への縮小。4x4 画素を均等に拾い、孤立した星がちらつきや筋にならないようにする。
const SHRINK = /* glsl */ `
in vec2 vUv;
out vec4 color;
uniform sampler2D tex;
uniform vec2 dir;
void main() {
  vec3 s = texture(tex, vUv + dir).rgb + texture(tex, vUv - dir).rgb
         + texture(tex, vUv + vec2(dir.x, -dir.y)).rgb + texture(tex, vUv + vec2(-dir.x, dir.y)).rgb;
  color = vec4(min(s * 0.25, vec3(60.0)), 1.0);
}`

const BLUR = /* glsl */ `
in vec2 vUv;
out vec4 color;
uniform sampler2D tex;
uniform vec2 dir;
void main() {
  vec3 s = texture(tex, vUv).rgb * 0.1964;
  s += (texture(tex, vUv + dir * 1.4117).rgb + texture(tex, vUv - dir * 1.4117).rgb) * 0.2969;
  s += (texture(tex, vUv + dir * 3.2941).rgb + texture(tex, vUv - dir * 3.2941).rgb) * 0.0945;
  s += (texture(tex, vUv + dir * 5.1765).rgb + texture(tex, vUv - dir * 5.1765).rgb) * 0.0104;
  color = vec4(min(s, vec3(60.0)), 1.0);
}`

const DEVELOP = /* glsl */ `
in vec2 vUv;
out vec4 color;
uniform sampler2D tex;
uniform sampler2D near;
uniform sampler2D wide;
uniform float exposure;
uniform float aspect;
float noise(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  vec3 c = texture(tex, vUv).rgb + texture(near, vUv).rgb * 0.34 + texture(wide, vUv).rgb * 0.26;
  c *= exposure;
  float l = max(max(c.r, c.g), max(c.b, 1e-6));
  float m = asinh(l * 9.0) / asinh(9.0 * 14.0);
  m = min(m, 1.0);
  vec3 hue = c / l;
  hue = mix(hue, vec3(1.0), 0.45 * smoothstep(0.62, 1.0, m));
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);
  vec3 sky = mix(vec3(0.021, 0.027, 0.055), vec3(0.006, 0.008, 0.018), smoothstep(0.0, 0.95, length(p)));
  vec3 rgb = sky + hue * m * (1.0 - sky);
  color = vec4(rgb + (noise(gl_FragCoord.xy) - 0.5) / 200.0, 1.0);
}`

interface Target {
  tex: WebGLTexture
  fbo: WebGLFramebuffer
  w: number
  h: number
}

export class Glow {
  private readonly gl: GL
  /** 星の光を足し合わせる先と、にじみの作業用(1/4 が 2 枚、1/16 が 2 枚)。 */
  private readonly target: Target
  private readonly small: Target[]
  private readonly shrink: Program
  private readonly blur: Program
  private readonly develop: Program

  constructor(gl: GL) {
    this.gl = gl
    allowHalfFloat(gl)
    const open = (): Target => {
      const tex = gl.createTexture()
      const fbo = gl.createFramebuffer()
      gl.bindTexture(gl.TEXTURE_2D, tex)
      for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR)
      for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      return { tex, fbo, w: 0, h: 0 }
    }
    this.target = open()
    this.small = [open(), open(), open(), open()]
    this.shrink = new Program(gl, QUAD, SHRINK)
    this.blur = new Program(gl, QUAD, BLUR)
    this.develop = new Program(gl, QUAD, DEVELOP)
  }

  resize(w: number, h: number): void {
    const { gl } = this
    const size = (t: Target, d: number): void => {
      const [tw, th] = [w, h].map(x => Math.max(1, Math.round(x / d)))
      if (t.w === tw && t.h === th) return
      t.w = tw
      t.h = th
      gl.bindTexture(gl.TEXTURE_2D, t.tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, tw, th, 0, gl.RGBA, gl.HALF_FLOAT, null)
    }
    size(this.target, 1)
    this.small.forEach((t, i) => size(t, i < 2 ? 4 : 16))
  }

  /** 光を足し合わせ始める(この後に描いたものが現像される)。 */
  begin(): void {
    const { gl, target } = this
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
    gl.viewport(0, 0, target.w, target.h)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  private pass(p: Program, from: Target, to: Target, x: number, y: number): void {
    const { gl } = this
    p.use()
    gl.uniform2f(p.loc('dir'), x / from.w, y / from.h)
    gl.bindTexture(gl.TEXTURE_2D, from.tex)
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo)
    gl.viewport(0, 0, to.w, to.h)
    gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]) // 全面を描き直すので、前の中身は要らない
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  present(exposure: number): void {
    const { gl, develop: p, target } = this
    const [a, b, c, d] = this.small
    this.pass(this.shrink, target, a, 1, 1)
    this.pass(this.blur, a, b, 1, 0)
    this.pass(this.blur, b, a, 0, 1)
    this.pass(this.shrink, a, c, 1, 1)
    this.pass(this.blur, c, d, 1, 0)
    this.pass(this.blur, d, c, 0, 1)
    p.use()
    gl.uniform1f(p.loc('exposure'), exposure)
    gl.uniform1f(p.loc('aspect'), target.w / target.h)
    ;[['tex', target], ['near', a], ['wide', c]].forEach(([name, t], i) => {
      gl.uniform1i(p.loc(name as string), i)
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D, (t as Target).tex)
    })
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  dispose(): void {
    const { gl } = this
    for (const t of [this.target, ...this.small]) {
      gl.deleteFramebuffer(t.fbo)
      gl.deleteTexture(t.tex)
    }
    for (const p of [this.shrink, this.blur, this.develop]) p.dispose()
  }
}
