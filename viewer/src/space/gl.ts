// src/space/gl.ts
// WebGL2 の薄い道具: 描画面を開き、シェーダを組み立てる。
//
// 注意:
// - シェーダの変換は GPU 側に頼むだけで、終わりを待たない(待つと起動が止まる)。
//   失敗は、最初に使う前の check で例外にする。

export type GL = WebGL2RenderingContext

const SORRY = 'この端末かブラウザでは 3D の表示(WebGL 2)を使えません。別のブラウザか、ハードウェア支援を有効にしてお試しください'

export function openGL(canvas: HTMLCanvasElement): GL {
  const gl = canvas.getContext('webgl2', {
    alpha: false, depth: false, stencil: false, antialias: false, powerPreference: 'high-performance',
  })
  if (!gl) throw new Error(SORRY)
  return gl
}

/** 半精度の描画先を使えるようにする。描画面を失った後は、もう一度呼ぶ。 */
export function allowHalfFloat(gl: GL): void {
  const ok = [gl.getExtension('EXT_color_buffer_float'), gl.getExtension('EXT_color_buffer_half_float')]
  if (!ok.some(Boolean) && !gl.isContextLost()) throw new Error(SORRY)
}

export class Program {
  private readonly gl: GL
  private readonly id: WebGLProgram
  private readonly parts: WebGLShader[]
  private readonly at = new Map<string, WebGLUniformLocation | null>()
  private checked = false

  /** 頂点属性は、宣言した順に 0 番から割り当てる。 */
  constructor(gl: GL, vert: string, frag: string, attribs: string[] = []) {
    this.gl = gl
    this.id = gl.createProgram()
    this.parts = [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, frag]].map(([kind, src]) => {
      const s = gl.createShader(kind as number) as WebGLShader
      gl.shaderSource(s, `#version 300 es\nprecision highp float;\nprecision highp sampler2D;\n${src}`)
      gl.compileShader(s)
      gl.attachShader(this.id, s)
      return s
    })
    attribs.forEach((name, i) => gl.bindAttribLocation(this.id, i, name))
    gl.linkProgram(this.id)
  }

  private check(): void {
    const { gl } = this
    this.checked = true
    if (!gl.getProgramParameter(this.id, gl.LINK_STATUS) && !gl.isContextLost()) {
      const log = [gl.getProgramInfoLog(this.id), ...this.parts.map(s => gl.getShaderInfoLog(s))]
      throw new Error(`シェーダを準備できません: ${log.filter(Boolean).join(' / ')}`)
    }
    this.parts.forEach(s => gl.deleteShader(s))
  }

  use(): void {
    if (!this.checked) this.check()
    this.gl.useProgram(this.id)
  }

  /** uniform の場所(use の後に呼ぶ)。 */
  loc(name: string): WebGLUniformLocation | null {
    let u = this.at.get(name)
    if (u === undefined) {
      u = this.gl.getUniformLocation(this.id, name)
      this.at.set(name, u)
    }
    return u
  }

  dispose(): void {
    this.gl.deleteProgram(this.id)
  }
}

/** 補間も繰り返しもしないテクスチャ。 */
export function dataTexture(gl: GL): WebGLTexture {
  const t = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, t)
  for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST)
  for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE)
  return t
}
