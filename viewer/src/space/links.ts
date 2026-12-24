// src/space/links.ts
// 選んだ記事から出ている実際のリンク(両端の色が違う細い線の束)。

import type { Camera } from './camera'
import { Program } from './gl'
import type { GL } from './gl'

const VERT = /* glsl */ `
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
in vec3 position;
in vec3 tint;
out vec3 vColor;
void main() {
  vColor = tint;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}`

const FRAG = /* glsl */ `
uniform float uAlpha;
in vec3 vColor;
out vec4 color;
void main() { color = vec4(vColor * uAlpha, uAlpha); }`

export class Links {
  /** 線の数。 */
  count = 0
  private readonly gl: GL
  private readonly program: Program
  private readonly vao: WebGLVertexArrayObject
  private readonly buffers: WebGLBuffer[]

  constructor(gl: GL) {
    this.gl = gl
    this.program = new Program(gl, VERT, FRAG, ['position', 'tint'])
    this.vao = gl.createVertexArray()
    this.buffers = [gl.createBuffer(), gl.createBuffer()]
    gl.bindVertexArray(this.vao)
    this.buffers.forEach((b, i) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, b)
      gl.enableVertexAttribArray(i)
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 0, 0)
    })
    gl.bindVertexArray(null)
  }

  private fill(i: number, data: Float32Array<ArrayBuffer>): void {
    const { gl } = this
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[i])
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
  }

  /** 1 本につき 6 つずつの値(両端の座標)。 */
  move(ends: Float32Array<ArrayBuffer>): void {
    this.fill(0, ends)
  }

  /** 1 本につき 6 つずつの値(両端の座標と、両端の色)。 */
  set(ends: Float32Array<ArrayBuffer>, tints: Float32Array<ArrayBuffer>): void {
    this.count = ends.length / 6
    this.fill(0, ends)
    this.fill(1, tints)
  }

  draw(camera: Camera, alpha: number): void {
    if (!this.count) return
    const { gl, program: p } = this
    p.use()
    gl.uniformMatrix4fv(p.loc('viewMatrix'), false, camera.view)
    gl.uniformMatrix4fv(p.loc('projectionMatrix'), false, camera.proj)
    gl.uniform1f(p.loc('uAlpha'), alpha)
    gl.bindVertexArray(this.vao)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.drawArrays(gl.LINES, 0, this.count * 2)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  dispose(): void {
    const { gl } = this
    this.program.dispose()
    gl.deleteVertexArray(this.vao)
    this.buffers.forEach(b => gl.deleteBuffer(b))
  }
}
