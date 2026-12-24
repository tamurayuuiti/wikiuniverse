// tests/space.test.ts
// 描画に依存しない計算の単体テスト(node --test。型は Node がそのまま読み飛ばす)。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { UNPLACED, byBrightness, decodeStars, galaxyOf, starPosition } from '../src/data/atlas.ts'
import { Camera } from '../src/space/camera.ts'
import { rgb, sway } from '../src/space/color.ts'
import { arrange } from '../src/space/constellation.ts'
import { brightest, ranges } from '../src/space/cull.ts'
import { Taken } from '../src/space/labels.ts'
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

function shot(v, w = 1280, h = 800, dx = 0, dy = 0) {
  const c = new Camera(46)
  c.place(eyeOf(v), v.target, w, h, dx, dy, 0.1, 20000)
  return c
}

test('カメラ: 注視点は、中央からずらした分だけ離れた所に映る', () => {
  const v = view({ target: [30, -20, 5], yaw: 1.2 })
  const p = shot(v).project(30, -20, 5)
  near(p.x, 640)
  near(p.y, 400)
  near(p.depth, 100, 1e-9)
  const q = shot(v, 1280, 800, 175, 80).project(30, -20, 5)
  near(q.x, 640 - 175)
  near(q.y, 400 - 80)
  const up = shot(v).project(30, -20, 6)
  assert.ok(up.y < p.y && Math.abs(up.x - p.x) < 1e-6, '宇宙の上は、画面の上')
  assert.ok(shot(v).project(...eyeOf({ ...v, dist: 200 })).depth < 0, '後ろの点は奥行きが負')
})

test('カメラ: GPU に渡す行列は project と同じ点を指す', () => {
  const c = shot(view({ yaw: 2.1, pitch: -0.7 }), 375, 812, 12, 146)
  const mul = (m, a) => [0, 1, 2, 3].map(r => a.reduce((t, x, k) => t + m[k * 4 + r] * x, 0))
  const [x, y, , w] = mul(c.proj, mul(c.view, [11, -7, 4, 1]))
  const p = c.project(11, -7, 4)
  near(((x / w + 1) * 375) / 2, p.x, 1e-6)
  near(((1 - y / w) * 812) / 2, p.y, 1e-6)
})

test('見えない銀河だけを省く: 画面に映る点を持つ球は、必ず残る', () => {
  let seed = 7
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  let kept = 0
  for (let k = 0; k < 400; k++) {
    const c = shot(view({ yaw: rnd() * 6, pitch: rnd() * 2 - 1, dist: 5 + rnd() * 300 }), 1280, 800, 175 * rnd(), 140 * rnd())
    const b = { x: rnd() * 400 - 200, y: rnd() * 400 - 200, z: rnd() * 100 - 50, r: rnd() * 40 }
    const seen = c.sees(b, 56)
    kept += seen
    if (seen) continue
    for (let i = 0; i < 200; i++) {
      const [yaw, z] = [rnd() * 7, rnd() * 2 - 1]
      const s = Math.sqrt(1 - z * z) * b.r
      const p = c.project(b.x + s * Math.cos(yaw), b.y + s * Math.sin(yaw), b.z + z * b.r)
      assert.ok(p.depth <= 0 || p.x < -56 || p.x > 1336 || p.y < -56 || p.y > 856)
    }
  }
  assert.ok(kept > 50 && kept < 350, `残した球 ${kept}`)
})

test('描く範囲: 明るい方から数えた数を銀河ごとに分け、続く範囲はつなぐ', () => {
  const galaxies = [{ start: 0, n: 3 }, { start: 3, n: 0 }, { start: 3, n: 4 }, { start: 7, n: 2 }]
  const mag = new Uint8Array([9, 5, 5, 200, 5, 5, 1, 5, 0])
  const order = byBrightness(mag)
  for (let k = 0; k <= mag.length; k++) {
    const want = galaxies.map(g => order.subarray(0, k).filter(id => id >= g.start && id < g.start + g.n).length)
    assert.deepEqual([...brightest(galaxies, mag, order, k)], want, `先頭 ${k} 個`)
  }
  const [firsts, lengths] = [new Int32Array(4), new Int32Array(4)]
  const run = (counts, seen) => {
    const k = ranges(galaxies, Uint32Array.from(counts), seen, firsts, lengths)
    return [...firsts.subarray(0, k)].map((f, i) => [f, lengths[i]])
  }
  assert.deepEqual(run([3, 0, 4, 2], () => true), [[0, 9]])
  assert.deepEqual(run([3, 0, 4, 2], i => i !== 2), [[0, 3], [7, 2]])
  assert.deepEqual(run([2, 0, 4, 2], () => true), [[0, 2], [3, 6]])
  assert.deepEqual(run([3, 0, 4, 2], () => false), [])
})

test('色: 振らなければ元の色のまま、振っても範囲に収まる', () => {
  for (const hex of ['#4f8cff', '#e0a040', '#808080', '#ffffff']) {
    sway(rgb(hex), -0.0).forEach((x, i) => assert.ok(x >= 0 && x <= 1 && Math.abs(x - rgb(hex)[i]) < 0.06))
    for (const v of [-0.5, 0.5]) sway(rgb(hex), v).forEach(x => assert.ok(x >= 0 && x <= 1))
  }
})

test('題名の重なり: 帯に分けて調べても、総当たりと同じ答えになる', () => {
  let seed = 11
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const taken = new Taken()
  const all = []
  let hits = 0
  for (let k = 0; k < 600; k++) {
    const [x, y] = [rnd() * 1400 - 60, rnd() * 900 - 60]
    const b = [x, y, x + 20 + rnd() * 160, y + 10 + rnd() * (k % 20 ? 30 : 500)]
    const want = all.some(a => b[0] < a[2] && b[2] > a[0] && b[1] < a[3] && b[3] > a[1])
    assert.equal(taken.hits(...b), want)
    if (want) hits++
    else {
      taken.add(...b)
      all.push(b)
    }
  }
  assert.ok(hits > 100 && all.length > 50, `重なり ${hits} 件`)
})
