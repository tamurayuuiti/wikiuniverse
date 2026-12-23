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

import * as THREE from 'three'

const QUAD = /* glsl */ `
out vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`

// 1/4 への縮小。4x4 画素を均等に拾い、孤立した星がちらつきや筋にならないようにする。
const SHRINK = /* glsl */ `
precision highp float;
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
precision highp float;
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
precision highp float;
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

export class Glow {
  readonly target: THREE.WebGLRenderTarget
  private readonly small: THREE.WebGLRenderTarget[]
  private readonly scene = new THREE.Scene()
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private readonly quad: THREE.Mesh
  private readonly shrink: THREE.ShaderMaterial
  private readonly blur: THREE.ShaderMaterial
  private readonly develop: THREE.ShaderMaterial
  private readonly renderer: THREE.WebGLRenderer

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer
    const rt = (): THREE.WebGLRenderTarget =>
      new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        depthBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
      })
    this.target = rt()
    this.small = [rt(), rt(), rt(), rt()]
    const make = (frag: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: QUAD,
        fragmentShader: frag,
        uniforms,
        depthTest: false,
        depthWrite: false,
      })
    this.shrink = make(SHRINK, { tex: { value: null }, dir: { value: new THREE.Vector2() } })
    this.blur = make(BLUR, { tex: { value: null }, dir: { value: new THREE.Vector2() } })
    this.develop = make(DEVELOP, {
      tex: { value: this.target.texture },
      near: { value: this.small[0].texture },
      wide: { value: this.small[2].texture },
      exposure: { value: 1 },
      aspect: { value: 1 },
    })
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blur)
    this.scene.add(this.quad)
  }

  resize(w: number, h: number): void {
    this.target.setSize(w, h)
    const s = (k: number, d: number): void =>
      this.small[k].setSize(Math.max(1, Math.round(w / d)), Math.max(1, Math.round(h / d)))
    s(0, 4)
    s(1, 4)
    s(2, 16)
    s(3, 16)
    this.develop.uniforms.aspect.value = w / Math.max(1, h)
  }

  private pass(
    mat: THREE.ShaderMaterial, from: THREE.WebGLRenderTarget, to: THREE.WebGLRenderTarget, x: number, y: number,
  ): void {
    this.quad.material = mat
    mat.uniforms.tex.value = from.texture
    ;(mat.uniforms.dir.value as THREE.Vector2).set(x / from.width, y / from.height)
    this.renderer.setRenderTarget(to)
    this.renderer.render(this.scene, this.cam)
  }

  present(exposure: number): void {
    const [a, b, c, d] = this.small
    this.pass(this.shrink, this.target, a, 1, 1)
    this.pass(this.blur, a, b, 1, 0)
    this.pass(this.blur, b, a, 0, 1)
    this.pass(this.shrink, a, c, 1, 1)
    this.pass(this.blur, c, d, 1, 0)
    this.pass(this.blur, d, c, 0, 1)
    this.quad.material = this.develop
    this.develop.uniforms.exposure.value = exposure
    this.renderer.setRenderTarget(null)
    this.renderer.render(this.scene, this.cam)
  }

  dispose(): void {
    this.target.dispose()
    this.small.forEach(t => t.dispose())
    this.shrink.dispose()
    this.blur.dispose()
    this.develop.dispose()
    this.quad.geometry.dispose()
  }
}
