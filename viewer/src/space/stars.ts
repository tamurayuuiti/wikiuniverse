// src/space/stars.ts
// 全記事の星(1 回の描画命令で全点を描く)。
//
// 責務:
// - 星の頂点データ、銀河ごとの位置・色・濃さを持つ小さなテクスチャ、シェーダ
// - 絞り込みや注目による銀河ごとの濃さの変化(なめらかに追従)
//
// 注意:
// - 遠くの星は 1px 未満になる。大きさを下限で止める代わりに明るさを落とし、
//   「引いても寄っても同じ星空」に見えるようにする(LOD の切り替えが無い)。
// - 描く順は明るい順。処理が追いつかない環境では、暗い星から数を減らせる。
// - 色と明るさの圧縮は glow.ts が行う。ここでは光量をそのまま足し合わせる。

import * as THREE from 'three'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'

const VERT = /* glsl */ `
precision highp float;
precision highp sampler2D;
in vec3 aLocal;
in float aGal;
in float aMag;
uniform sampler2D uPlace;   // 中心 xyz + 半径
uniform sampler2D uTint;    // 色 rgb + 星の間隔
uniform sampler2D uWeight;  // 濃さ
uniform float uProj;        // 距離 1 における世界 1 あたりの px
uniform float uTime;
uniform float uGain;
uniform float uDpr;
out vec3 vColor;
out float vSoft;

ivec2 cell(float g) { int i = int(g + 0.5); return ivec2(i & 63, i >> 6); }

void main() {
  ivec2 c = cell(aGal);
  vec4 place = texelFetch(uPlace, c, 0);
  vec4 own = texelFetch(uTint, c, 0);
  vec3 tint = own.rgb;
  float weight = texelFetch(uWeight, c, 0).r;
  vec4 mv = viewMatrix * vec4(place.xyz + aLocal * place.w, 1.0);
  gl_Position = projectionMatrix * mv;
  float dist = max(-mv.z, 1e-3);
  // 有名な記事ほど大きく明るい。差は指数で広げる(ほとんどの星は暗い)。
  float fame = pow(aMag, 3.2);
  // まばらな銀河の星は大きめに。どの銀河も眺めたときに形が見えるようにする。
  float world = 0.02 + 0.12 * own.a + 0.34 * fame;
  float px = world * uProj / dist;
  float floorPx = 1.5 * uDpr;
  float size = clamp(px, floorPx, 46.0 * uDpr);
  float light = (0.20 + 1.6 * fame) * pow(min(1.0, px / floorPx), 0.62);
  // 間近の星は画面を覆うので、大きさに応じて面の明るさを落とす。
  light *= 1.0 / (1.0 + pow(size / (15.0 * uDpr), 1.5));
  float twinkle = 1.0 + 0.16 * fame * sin(uTime * 1.7 + aGal * 3.1 + aLocal.x * 91.0);
  light *= smoothstep(0.02, 0.10, dist) * weight * twinkle * uGain;
  // 明るい星ほど白に近づける(恒星らしい色の幅)。
  vColor = mix(tint, vec3(1.0, 0.97, 0.92), 0.10 + 0.55 * fame) * light;
  vSoft = smoothstep(2.5 * uDpr, 9.0 * uDpr, size);
  gl_PointSize = size * mix(1.0, 2.4, vSoft);
  if (light < 1e-6) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`

const FRAG = /* glsl */ `
precision highp float;
in vec3 vColor;
in float vSoft;
out vec4 color;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r = length(p);
  if (r > 1.0) discard;
  float dot_ = 1.0 - smoothstep(0.55, 1.0, r);
  float glow = 2.2 * exp(-r * r * 26.0) + 0.42 * exp(-r * 5.2) * (1.0 - r);
  color = vec4(vColor * mix(dot_, glow, vSoft), 1.0);
}`

export class Stars {
  readonly points: THREE.Points
  private readonly mat: THREE.RawShaderMaterial
  private readonly geo: THREE.BufferGeometry
  private readonly weight: Float32Array<ArrayBuffer>
  private readonly goal: Float32Array
  private readonly weightTex: THREE.DataTexture
  private readonly textures: THREE.DataTexture[]
  private moving = true
  private readonly total: number
  private shown: number
  private fraction = 1
  /** 全部の星の位置を GPU へ送り直す必要があるか。 */
  private whole = true

  constructor(a: Atlas) {
    const n = a.mag.length
    const G = a.galaxies.length
    this.total = n
    this.shown = n
    const gal = new Uint16Array(n)
    a.galaxies.forEach((g, i) => gal.fill(i, g.start, g.start + g.n))
    const geo = new THREE.BufferGeometry()
    const local = new THREE.BufferAttribute(a.local, 3, true)
    local.onUpload(() => {
      this.whole = false
    })
    geo.setAttribute('aLocal', local)
    geo.setAttribute('aGal', new THREE.BufferAttribute(gal, 1, false))
    geo.setAttribute('aMag', new THREE.BufferAttribute(a.mag, 1, true))
    geo.setIndex(new THREE.BufferAttribute(a.order, 1))
    this.geo = geo

    const h = Math.max(1, Math.ceil(G / 64))
    const place = new Float32Array(64 * h * 4)
    const tint = new Float32Array(64 * h * 4)
    this.weight = new Float32Array(64 * h)
    this.goal = new Float32Array(64 * h).fill(1)
    const c = new THREE.Color()
    const hsl = { h: 0, s: 0, l: 0 }
    a.galaxies.forEach((g, i) => {
      place.set([g.x, g.y, g.z, g.r], i * 4)
      c.set(fieldOf(a, i).color).getHSL(hsl)
      // 同じ分野の中でも銀河ごとに少し色を振り、隣どうしを見分けやすくする。
      const v = Math.sin(i * 12.9898) * 0.5
      c.setHSL((hsl.h + v * 0.055 + 1) % 1, hsl.s * (0.92 + v * 0.16), hsl.l * (1 + v * 0.18))
      tint.set([c.r, c.g, c.b, Math.min(1.2, g.r / Math.sqrt(g.n))], i * 4)
    })
    const tex = (data: Float32Array<ArrayBuffer>, format: THREE.PixelFormat): THREE.DataTexture => {
      const t = new THREE.DataTexture(data, 64, h, format, THREE.FloatType)
      t.needsUpdate = true
      return t
    }
    this.weightTex = tex(this.weight, THREE.RedFormat)
    const placeTex = tex(place, THREE.RGBAFormat)
    const tintTex = tex(tint, THREE.RGBAFormat)
    this.textures = [this.weightTex, placeTex, tintTex]

    this.mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: `uniform mat4 viewMatrix;\nuniform mat4 projectionMatrix;\n${VERT}`,
      fragmentShader: FRAG,
      uniforms: {
        uPlace: { value: placeTex },
        uTint: { value: tintTex },
        uWeight: { value: this.weightTex },
        uProj: { value: 1 },
        uTime: { value: 0 },
        uGain: { value: 1 },
        uDpr: { value: 1 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    })
    this.points = new THREE.Points(geo, this.mat)
    this.points.frustumCulled = false
  }

  /** 銀河ごとの濃さの目標値を決める。 */
  setWeights(f: (gal: number) => number, count: number): void {
    for (let i = 0; i < count; i++) this.goal[i] = f(i)
    this.moving = true
  }

  /** 描く星の割合(暗い星から省く)。 */
  setFraction(f: number): void {
    this.fraction = f
    this.geo.setDrawRange(0, Math.min(this.shown, Math.max(1, Math.floor(this.total * f))))
  }

  /** 明るい順に shown 個まで場所が届いた。 */
  setShown(shown: number): void {
    this.shown = shown
    const local = this.geo.getAttribute('aLocal') as THREE.BufferAttribute
    this.whole = true
    local.clearUpdateRanges()
    local.needsUpdate = true
    this.setFraction(this.fraction)
  }

  /** 記事 start から n 個の位置が細かくなった。 */
  refined(start: number, n: number): void {
    const local = this.geo.getAttribute('aLocal') as THREE.BufferAttribute
    if (!this.whole) local.addUpdateRange(start * 3, n * 3)
    local.needsUpdate = true
  }

  /** 濃さが変わっている途中なら true を返す。 */
  update(time: number, dt: number, proj: number, dpr: number, gain: number): boolean {
    const u = this.mat.uniforms
    u.uTime.value = time
    u.uProj.value = proj
    u.uDpr.value = dpr
    u.uGain.value = gain
    if (!this.moving) return false
    const k = 1 - Math.exp(-dt * 5)
    let rest = 0
    for (let i = 0; i < this.weight.length; i++) {
      const d = this.goal[i] - this.weight[i]
      this.weight[i] += d * k
      rest = Math.max(rest, Math.abs(d))
    }
    if (rest < 1e-3) this.moving = false
    this.weightTex.needsUpdate = true
    return this.moving
  }

  dispose(): void {
    this.geo.dispose()
    this.mat.dispose()
    this.textures.forEach(t => t.dispose())
  }
}
