// tests/space.test.ts
// 描画に依存しない計算の単体テスト(node --test。型は Node がそのまま読み飛ばす)。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { UNPLACED, byBrightness, decodeStars, galaxyOf, starPosition } from '../src/data/atlas.ts'
import { arrange } from '../src/space/constellation.ts'
import { LIMIT, Rig, eyeOf, flightAt, planFlight } from '../src/space/rig.ts'

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`)
const view = (o = {}) => ({ target: [0, 0, 0], dist: 100, yaw: 0, pitch: 0.5, ...o })

function stars(n) {
  const buf = new ArrayBuffer(8 + 7 * n)
  new Uint8Array(buf).set([0x57, 0x55, 0x41, 0x31])
  new DataView(buf).setUint32(4, n, true)
  return buf
}

test('stars.bin: 位置と明るさを分け、版の食い違いを拒む', () => {
  const buf = stars(3)
  new Int16Array(buf, 8, 9).set([1, 2, 3, 4, 5, 6, 7, 8, 9])
  new Uint8Array(buf, 26, 3).set([10, 20, 30])
  const s = decodeStars(buf, 3)
  assert.deepEqual([...s.local], [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual([...s.mag], [10, 20, 30])
  assert.throws(() => decodeStars(buf, 4))
  assert.throws(() => decodeStars(new ArrayBuffer(29), 3))
})

test('星番号 → 銀河と位置(空の銀河を挟んでも正しい)', () => {
  const galaxies = [
    { start: 0, n: 2, x: 0, y: 0, z: 0, r: 1 },
    { start: 2, n: 0, x: 0, y: 0, z: 0, r: 1 },
    { start: 2, n: 3, x: 10, y: 20, z: 30, r: 2 },
  ]
  assert.deepEqual([0, 1, 2, 4].map(i => galaxyOf(galaxies, i)), [0, 0, 2, 2])
  const local = new Int16Array(15)
  local.set([32767, 0, -32767], 6)
  assert.deepEqual(starPosition({ galaxies, local }, 2), [12, 20, 28])
  local.fill(UNPLACED, 9)
  assert.deepEqual(starPosition({ galaxies, local }, 3), [10, 20, 30]) // 届く前は銀河の中心
})

test('明るい順の並べ替え', () => {
  assert.deepEqual([...byBrightness(new Uint8Array([5, 255, 0, 5, 9]))], [1, 4, 0, 3, 2])
})

test('飛行: 始点と終点に一致し、遠い移動では途中で引く', () => {
  const a = view()
  const b = view({ target: [5000, 0, 0], dist: 10, yaw: 6 })
  const f = planFlight(a, b)
  assert.deepEqual(flightAt(f, 0).target, a.target)
  assert.deepEqual(flightAt(f, 1).target, b.target)
  near(flightAt(f, 0).dist, 100)
  near(flightAt(f, 1).dist, 10)
  assert.ok(flightAt(f, 0.5).dist > 1000, '途中で全体が見える高さまで引く')
  assert.ok(Math.abs(f.to.yaw - a.yaw) <= Math.PI, '近い方へ回る')
  assert.ok(planFlight(a, view({ dist: 50 })).lift === 0, '近い移動では引かない')
})

test('カメラの台: ズームは範囲に収まり、カーソルの下の点は動かない', () => {
  const rig = new Rig(view())
  rig.zoom(0.5, 0.2, -0.1)
  for (let i = 0; i < 200; i++) rig.update(0.05)
  near(rig.view.dist, 50, 1e-3)
  // 注視面上で、画面の (0.2, -0.1) に見えていた点の位置は変わらない。
  near(rig.view.target[1] + 0.2 * 50, 0.2 * 100, 1e-2)
  for (let i = 0; i < 80; i++) rig.zoom(0.5)
  for (let i = 0; i < 400; i++) rig.update(0.05)
  near(rig.view.dist, LIMIT.min, 1e-3)
  near(Math.hypot(...eyeOf(view()).map((x, i) => x - view().target[i])), 100)
})

test('カメラの台: 飛行中に触れると、その場で止まり到着処理は呼ばれない', () => {
  const rig = new Rig(view())
  let arrived = 0
  rig.flyTo({ target: [100, 0, 0] }, () => arrived++)
  rig.update(0.3)
  rig.rotate(10, 0)
  assert.equal(rig.flying, false)
  for (let i = 0; i < 100; i++) rig.update(0.1)
  assert.equal(arrived, 0)
  rig.flyTo({ target: [50, 0, 0] }, () => arrived++)
  for (let i = 0; i < 100; i++) rig.update(0.1)
  assert.equal(arrived, 1)
  assert.deepEqual(rig.view.target, [50, 0, 0])
})

test('カメラの台: 飛行の途中で行き先が変わっても、位置も速さも途切れず、着く時刻は延びない', () => {
  const rig = new Rig(view())
  let arrived = 0
  rig.flyTo({ target: [400, 0, 0], dist: 20 }, () => arrived++)
  const plan = planFlight(view(), view({ target: [400, 0, 0], dist: 20 }))
  const dt = 1 / 120
  const xs: number[] = []
  let t = 0
  while (!arrived && t < 10) {
    // 途中で、星の位置が直る・別の全体像が分かる・別の所を押される
    if (Math.abs(t - 0.5) < dt / 2) rig.nudge([0, 8, 0])
    if (Math.abs(t - 0.9) < dt / 2) rig.redirect({ target: [420, 8, 0], dist: 30 })
    rig.update(dt)
    xs.push(rig.view.target[0])
    t += dt
  }
  assert.ok(t < plan.secs + 0.1, `${t} > ${plan.secs}`)
  rig.update(dt)
  assert.deepEqual([rig.view.target, rig.view.dist], [[420, 8, 0], 30])
  const v = xs.slice(1).map((x, i) => x - xs[i])
  const jolt = Math.max(...v.slice(1).map((x, i) => Math.abs(x - v[i])))
  assert.ok(jolt < Math.max(...v) * 0.08, `速さが飛んだ: ${jolt} / ${Math.max(...v)}`)

  // 着く間際のずれは、着いてからなめらかに直す。着いた後なら、その場から直す。
  rig.flyTo({ target: [0, 0, 0] })
  while (rig.flying) {
    rig.update(dt)
    if (rig.progress > 0.999 && rig.flying) break
  }
  rig.nudge([1, 0, 0])
  for (let i = 0; i < 600; i++) rig.update(dt)
  near(rig.view.target[0], 1, 1e-3)
  rig.nudge([0, 2, 0])
  for (let i = 0; i < 600; i++) rig.update(dt)
  near(rig.view.target[1], 2, 1e-3)
})

test('カメラの台: 止まったことが分かり、開始前の回転では慣性が残らない', () => {
  const rig = new Rig(view())
  assert.equal(rig.settled, true)
  rig.rotate(40, 20)
  rig.zoom(0.8, 0.1, 0.1)
  assert.equal(rig.settled, false)
  let n = 0
  while (!rig.settled && n < 600) {
    rig.update(1 / 60)
    n++
  }
  assert.ok(n < 120, `2 秒以内に止まる(${n} コマ)`)
  near(rig.view.yaw, -0.2)
  near(rig.view.dist, 80)
  rig.drift(0.1)
  assert.equal(rig.settled, true)
  near(rig.view.yaw, -0.1)
  rig.flyTo({ dist: 10 })
  assert.equal(rig.settled, false)
})

test('星座: 枠に収まり、重ならず、毎回同じ形になる', () => {
  const scores = Array.from({ length: 14 }, (_, i) => 1 - i * 0.05)
  const web = [[0, 1], [1, 2], [5, 9], [3, 13]]
  const p = arrange(scores, web)
  assert.deepEqual(p, arrange(scores, web))
  for (const q of p) assert.ok(Math.abs(q.x) <= 1 && Math.abs(q.y) <= 1)
  for (let i = 0; i < p.length; i++) {
    for (let j = i + 1; j < p.length; j++) {
      assert.ok(Math.hypot(p[i].x - p[j].x, p[i].y - p[j].y) > 0.12, `${i} と ${j} が近すぎる`)
    }
  }
  assert.deepEqual(arrange([], []), [])
  assert.equal(arrange([1], []).length, 1)
})
