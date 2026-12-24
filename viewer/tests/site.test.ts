// tests/site.test.ts
// 静的サイト版の読み取りの単体テスト(サーバの答えとの照合は site.check.ts)。

import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { COARSE, UNPLACED, byBrightness } from '../src/data/atlas.ts'
import { Varints, compareBytes, encode, hash64 } from '../src/data/site/codec.ts'
import { magnitudes, placeStars, refineStars } from '../src/data/site/client.ts'
import { normalize } from '../src/data/site/names.ts'
import { reader } from '../src/data/site/net.ts'

const original = globalThis.fetch
afterEach(() => {
  globalThis.fetch = original
})

const FILE = Uint8Array.from({ length: 200 }, (_, i) => i)
/** 配信先のまね。asked に「範囲」か「全体」を記録する。 */
function serve(asked: string[], respond: (range: [number, number] | null) => Response): void {
  globalThis.fetch = async (_url, init) => {
    const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('Range') ?? '')
    asked.push(m ? '範囲' : '全体')
    return respond(m ? [Number(m[1]), Number(m[2])] : null)
  }
}

test('可変長整数: 大きな値と符号つきの値を読み、途切れを拒む', () => {
  const v = new Varints(Uint8Array.from([5, 0x80, 0x01, 0xff, 0xff, 0xff, 0xff, 0x0f, 3, 4]))
  assert.deepEqual([v.next(), v.next(), v.next(), v.signed(), v.signed()], [5, 128, 0xffffffff, -2, 2])
  assert.throws(() => new Varints(Uint8Array.from([0x80])).next())
  const d = new Varints(Uint8Array.from([5, 0x80, 0x02, 3, 4, 9]))
  assert.deepEqual([...d.deltas(4)], [-3, 125, 123, 125])
  assert.equal(d.next(), 9)
  assert.throws(() => new Varints(Uint8Array.from([2, 2])).deltas(3))
})

test('題名のハッシュと正規化が、書き出し側と同じ値になる', () => {
  // 期待値は python: hashlib.blake2b(x, digest_size=8)
  const want = { 'ラーメン': '9e991bbb1016e995', '': 'e4a6a0577479b2b4', [`${'a'.repeat(128)}`]: 'f06643fe9c7e18da', [`${'日本'.repeat(60)}`]: '005286209f661ac8' }
  for (const [t, h] of Object.entries(want)) assert.equal(hash64(encode(t)).toString(16).padStart(16, '0'), h)
  assert.equal(normalize('ﾃﾞｰﾀ_ベース A'), 'でーたべーすa')
  assert.ok(compareBytes(encode('\uff5e'), encode('𠮷')) < 0) // JS の文字列比較では逆になる組
})

test('星の明るさ: 出版側の式と同じ値になる', () => {
  const indeg = Int32Array.from([0, 1, 7, 1023, 1024, 5000, 191_234])
  const top = Math.log2(2 + 191_234)
  assert.deepEqual([...magnitudes(indeg)], [...indeg].map(d => Math.round((255 * Math.log2(1 + d)) / top)))
})

test('星の位置: 明るい順に届いた分だけが置かれ、残りは未着のまま', () => {
  const order = byBrightness(Uint8Array.from([10, 200, 50]))
  assert.deepEqual([...order], [1, 2, 0])
  const local = new Int16Array(9).fill(UNPLACED)
  // 2 個分: (-32767, 0, 1) と (258, -1, 32767) の上位バイトを x,x,y,y,z,z の順で
  placeStars(local, order, 0, Uint8Array.from([0x80, 1, 0, 0xff, 0, 0x7f]))
  assert.deepEqual([...local], [UNPLACED, UNPLACED, UNPLACED, -32640, 128, 128, 384, -128, 32640])
  for (const [i, x] of [-32767, 0, 1, 258, -1, 32767].entries()) assert.ok(Math.abs(local[3 + i] - x) <= COARSE * 32767)
  // 下位バイトが届くと、元の位置に一致する
  refineStars(local, 1, Uint8Array.from([1, 0, 1, 2, 0xff, 0xff]))
  assert.deepEqual([...local.slice(3)], [-32767, 0, 1, 258, -1, 32767])
})

test('通信: 要る範囲だけを読む', async () => {
  const asked: string[] = []
  serve(asked, r => new Response(FILE.slice(r![0], r![1] + 1), { status: 206 }))
  const plain = globalThis.fetch
  let cache: RequestCache | undefined
  globalThis.fetch = (url, init) => {
    cache = init?.cache
    return plain(url, init)
  }
  assert.deepEqual([...(await reader('/')('a.bin', 10, 13))], [10, 11, 12])
  assert.deepEqual(asked, ['範囲'])
  assert.equal(cache, 'no-store') // 通すと、同じファイルへの並行した要求が 1 件ずつになる
})

test('通信: 部分取得に応えない配信先や、圧縮された部分には、全体を 1 度だけ読んで応じる', async () => {
  for (const status of [200, 206]) {
    const asked: string[] = []
    serve(asked, r => (r && status === 206
      ? new Response(FILE.slice(0, 3), { status, headers: { 'Content-Encoding': 'gzip' } })
      : new Response(FILE)))
    const read = reader('/')
    assert.deepEqual([...(await read('a.bin', 10, 13))], [10, 11, 12])
    assert.deepEqual([...(await read('a.bin', 50, 52))], [50, 51])
    assert.deepEqual(asked, ['範囲', '全体'])
  }
})

test('通信: 混雑はやり直し、版が変わって消えたファイルはすぐに伝える', async () => {
  const asked: string[] = []
  serve(asked, r => (asked.length < 2 ? new Response(null, { status: 503 }) : new Response(FILE.slice(r![0], r![1] + 1), { status: 206 })))
  assert.deepEqual([...(await reader('/')('a.bin', 1, 2))], [1])
  assert.equal(asked.length, 2)
  serve(asked, () => new Response(null, { status: 404 }))
  await assert.rejects(reader('/')('a.bin', 1, 2), /読み込み直して/)
  assert.equal(asked.length, 3)
})
