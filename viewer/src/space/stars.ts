// src/space/stars.ts
// 全記事の星(画面に入る銀河の星を、1 回の命令でまとめて描く)。
//
// 責務:
// - 星の頂点データ、銀河ごとの位置・色・濃さを持つ小さなテクスチャ、シェーダ
// - 絞り込みや注目による銀河ごとの濃さの変化(なめらかに追従)
//
// 注意:
// - 遠くの星は 1px 未満になる。大きさを下限で止める代わりに明るさを落とし、
//   「引いても寄っても同じ星空」に見えるようにする(LOD の切り替えが無い)。
// - 画面に掛からない銀河は、頂点の計算ごと省く(掛かるものは 1 つも省かない)。
// - 処理が追いつかない環境では、暗い星から数を減らせる。
// - 光は足し合わせるだけなので、描く順は結果に関わらない。ただし銀河ごとに描くと、同じ画素に
//   続けて重なって足し合わせが詰まる(狭い画面の全景で約 1.7 倍)。大半の星が映る眺めでは、
//   画面に散らばる明るい順に全部を描く。
// - 色と明るさの圧縮は glow.ts が行う。ここでは光量をそのまま足し合わせる。

import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import type { Camera } from './camera'
import { rgb, sway } from './color'
import { brightest, ranges } from './cull'
import { Program, dataTexture } from './gl'
import type { GL } from './gl'

const VERT = /* glsl */ `
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
in vec4 aStar;              // 銀河の中の位置 xyz + 銀河番号(/ 32767)
in float aMag;
uniform sampler2D uPlace;   // 中心 xyz + 半径
uniform sampler2D uTint;    // 色 rgb + 星の間隔
uniform sampler2D uWeight;  // 濃さ
uniform float uProj;        // 距離 1 における世界 1 あたりの px
uniform float uTime;
uniform float uDpr;
out vec3 vColor;
out float vSoft;

ivec2 cell(float g) { int i = int(g + 0.5); return ivec2(i & 63, i >> 6); }

void main() {
  vec3 aLocal = aStar.xyz;
  float aGal = floor(aStar.w * 32767.0 + 0.5);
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
  light *= smoothstep(0.02, 0.10, dist) * weight * twinkle;
  // 明るい星ほど白に近づける(恒星らしい色の幅)。
  vColor = mix(tint, vec3(1.0, 0.97, 0.92), 0.10 + 0.55 * fame) * light;
  vSoft = smoothstep(2.5 * uDpr, 9.0 * uDpr, size);
  gl_PointSize = size * mix(1.0, 2.4, vSoft);
  if (light < 1e-6) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`

const FRAG = /* glsl */ `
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

/** 星がはみ出しうる幅(px)。シェーダの大きさの上限(46 × 2.4)の半分。 */
const SPREAD = 56
/** 銀河ごとの値を並べるテクスチャの幅(シェーダの cell と同じ)。 */
const ROW = 64
/** 映る星の割合がこれを超えたら、銀河で選ばずに明るい順で全部を描く。 */
const MOST = 0.6
/** 一度に詰め替えて送る星の数。 */
const BATCH = 1 << 16

export class Stars {
  private readonly atlas: Atlas
  private readonly gl: GL
  private readonly program: Program
  private readonly multi: WEBGL_multi_draw | null
  private readonly vao: WebGLVertexArrayObject
  private readonly place: WebGLBuffer
  private readonly bright: WebGLBuffer
  private readonly order: WebGLBuffer
  private readonly placeTex: WebGLTexture
  private readonly tintTex: WebGLTexture
  private readonly weightTex: WebGLTexture
  private readonly weight: Float32Array<ArrayBuffer>
  private readonly goal: Float32Array
  private readonly rows: number
  private readonly firsts: Int32Array
  private readonly lengths: Int32Array
  private counts: Uint32Array
  /** 描く星の数(counts の合計)。 */
  private total: number
  private moving = true
  private shown: number
  private fraction: number
  /** GPU へ送り直す星(銀河番号)。all は全部。 */
  private readonly late = new Set<number>()
  private all = true

  /** from を渡すと、濃さと描く数を引き継ぐ。 */
  constructor(gl: GL, a: Atlas, from?: Stars) {
    this.gl = gl
    this.atlas = a
    const G = a.galaxies.length
    this.shown = from?.shown ?? a.mag.length
    this.counts = from?.counts ?? brightest(a.galaxies, a.mag, a.order, this.shown)
    this.fraction = from?.fraction ?? 1
    this.total = from?.total ?? this.shown
    this.firsts = new Int32Array(G)
    this.lengths = new Int32Array(G)
    this.program = new Program(gl, VERT, FRAG, ['aStar', 'aMag'])
    this.multi = gl.getExtension('WEBGL_multi_draw')

    this.vao = gl.createVertexArray()
    gl.bindVertexArray(this.vao)
    this.place = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.place)
    gl.bufferData(gl.ARRAY_BUFFER, a.mag.length * 8, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.SHORT, true, 8, 0)
    this.bright = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bright)
    gl.bufferData(gl.ARRAY_BUFFER, a.mag, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 1, gl.UNSIGNED_BYTE, true, 1, 0)
    this.order = gl.createBuffer()
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.order)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, a.order, gl.STATIC_DRAW)
    gl.bindVertexArray(null)

    this.rows = Math.max(1, Math.ceil(G / ROW))
    const place = new Float32Array(ROW * this.rows * 4)
    const tint = new Float32Array(ROW * this.rows * 4)
    this.weight = from?.weight ?? new Float32Array(ROW * this.rows)
    this.goal = from?.goal ?? new Float32Array(ROW * this.rows).fill(1)
    a.galaxies.forEach((g, i) => {
      place.set([g.x, g.y, g.z, g.r], i * 4)
      // 同じ分野の中でも銀河ごとに少し色を振り、隣どうしを見分けやすくする。
      const v = Math.sin(i * 12.9898) * 0.5
      tint.set([...sway(rgb(fieldOf(a, i).color), v), Math.min(1.2, g.r / Math.sqrt(g.n))], i * 4)
    })
    const tex = (data: Float32Array<ArrayBuffer>, inner: number, format: number): WebGLTexture => {
      const t = dataTexture(gl)
      gl.texImage2D(gl.TEXTURE_2D, 0, inner, ROW, this.rows, 0, format, gl.FLOAT, data)
      return t
    }
    this.placeTex = tex(place, gl.RGBA32F, gl.RGBA)
    this.tintTex = tex(tint, gl.RGBA32F, gl.RGBA)
    this.weightTex = tex(this.weight, gl.R32F, gl.RED)
  }

  /** 銀河ごとの濃さの目標値を決める。 */
  setWeights(f: (gal: number) => number, count: number): void {
    for (let i = 0; i < count; i++) this.goal[i] = f(i)
    this.moving = true
  }

  /** 描く星の割合(暗い星から省く)。 */
  setFraction(f: number): void {
    const { galaxies, mag, order } = this.atlas
    this.fraction = f
    this.total = Math.min(this.shown, Math.max(1, Math.floor(mag.length * f)))
    this.counts = brightest(galaxies, mag, order, this.total)
  }

  /** 明るい順に shown 個まで場所が届いた。 */
  setShown(shown: number): void {
    this.shown = shown
    this.all = true
    this.setFraction(this.fraction)
  }

  /** 銀河 gal の位置が細かくなった。 */
  refined(gal: number): void {
    this.late.add(gal)
  }

  /** 濃さが変わっている途中なら true を返す。 */
  update(dt: number): boolean {
    if (!this.moving) return false
    const k = 1 - Math.exp(-dt * 5)
    let rest = 0
    for (let i = 0; i < this.weight.length; i++) {
      const d = this.goal[i] - this.weight[i]
      this.weight[i] += d * k
      rest = Math.max(rest, Math.abs(d))
    }
    if (rest < 1e-3) this.moving = false
    const { gl } = this
    gl.bindTexture(gl.TEXTURE_2D, this.weightTex)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ROW, this.rows, gl.RED, gl.FLOAT, this.weight)
    return this.moving
  }

  /** 新しくなった星の位置を GPU へ送る。 */
  private upload(): void {
    if (!this.all && !this.late.size) return
    const { gl, atlas: { galaxies, local } } = this
    const pack = new Int16Array(BATCH * 4)
    let from = 0
    let n = 0
    const send = (): void => {
      if (n) gl.bufferSubData(gl.ARRAY_BUFFER, from * 8, pack, 0, n * 4)
      from += n
      n = 0
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.place)
    for (const i of this.all ? galaxies.keys() : [...this.late].sort((a, b) => a - b)) {
      const g = galaxies[i]
      if (g.start !== from + n) {
        send()
        from = g.start
      }
      for (let id = g.start; id < g.start + g.n; id++) {
        pack[n * 4] = local[id * 3]
        pack[n * 4 + 1] = local[id * 3 + 1]
        pack[n * 4 + 2] = local[id * 3 + 2]
        pack[n * 4 + 3] = i
        if (++n === BATCH) send()
      }
    }
    send()
    this.all = false
    this.late.clear()
  }

  /** proj = 距離 1 における世界 1 あたりの px。 */
  draw(camera: Camera, time: number, proj: number, dpr: number): void {
    const { gl, program: p, firsts, lengths, atlas: { galaxies } } = this
    this.upload()
    const k = ranges(galaxies, this.counts, i => camera.sees(galaxies[i], SPREAD), firsts, lengths)
    if (!k) return
    let seen = 0
    for (let i = 0; i < k; i++) seen += lengths[i]
    p.use()
    gl.uniformMatrix4fv(p.loc('viewMatrix'), false, camera.view)
    gl.uniformMatrix4fv(p.loc('projectionMatrix'), false, camera.proj)
    gl.uniform1f(p.loc('uProj'), proj)
    gl.uniform1f(p.loc('uTime'), time)
    gl.uniform1f(p.loc('uDpr'), dpr)
    ;[['uPlace', this.placeTex], ['uTint', this.tintTex], ['uWeight', this.weightTex]].forEach(([name, tex], i) => {
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D, tex as WebGLTexture)
      gl.uniform1i(p.loc(name as string), i)
    })
    gl.activeTexture(gl.TEXTURE0)
    gl.bindVertexArray(this.vao)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    if (seen > this.total * MOST) gl.drawElements(gl.POINTS, this.total, gl.UNSIGNED_INT, 0)
    else if (this.multi) this.multi.multiDrawArraysWEBGL(gl.POINTS, firsts, 0, lengths, 0, k)
    else for (let i = 0; i < k; i++) gl.drawArrays(gl.POINTS, firsts[i], lengths[i])
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  dispose(): void {
    const { gl } = this
    this.program.dispose()
    gl.deleteVertexArray(this.vao)
    for (const b of [this.place, this.bright, this.order]) gl.deleteBuffer(b)
    for (const t of [this.placeTex, this.tintTex, this.weightTex]) gl.deleteTexture(t)
  }
}
