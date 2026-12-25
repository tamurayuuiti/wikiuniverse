// tests/site.check.ts
// 静的サイト用データの読み手(src/data/site/)を、サーバの答えと突き合わせる。
//
//   node tests/site.check.ts <data/site> <answers.json>
//
// answers.json は tests/test_site.py が、出版した星の位置と query.Atlas の答えから作る。同じ良さの道や
// 同点の記事が複数あるときは、どちらを選んでもよいものとして比べる。

import assert from 'node:assert/strict'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { byBrightness } from '../src/data/atlas.ts'
import { Hall, magnitudes } from '../src/data/site/client.ts'
import { inflate } from '../src/data/site/codec.ts'
import { parseIndeg } from '../src/data/site/graph.ts'
import { Library } from '../src/data/site/library.ts'
import { readForms, seatPositions } from '../src/data/site/seats.ts'

const [site, file] = process.argv.slice(2)
const head = JSON.parse(await readFile(join(site, 'site.json'), 'utf8'))
const root = join(site, 'd', head.version)
const answers = JSON.parse(await readFile(file, 'utf8'))

const used = { asks: 0, bytes: 0, two: 0 }
/** 丸ごと読んだファイル(目次など)。 */
const whole: string[] = []
const read = async (name, from, to) => {
  if (from === undefined) {
    whole.push(name)
    return new Uint8Array(await readFile(join(root, name)))
  }
  used.asks++
  if (name.startsWith('two.')) used.two++
  used.bytes += to - from
  const f = await open(join(root, name))
  try {
    const b = new Uint8Array(to - from)
    await f.read(b, 0, to - from, from)
    return b
  } finally {
    await f.close()
  }
}
const universe = JSON.parse(await readFile(join(root, 'universe.json'), 'utf8'))
const n = universe.meta.n_articles
const indeg = parseIndeg(await inflate(await read('indeg.bin')), n)
const cross = await inflate(await read('cross.bin'))
const fresh = () => new Library(read, head, universe.galaxies.map(g => ({ ...g, macro: g.macro })), indeg, cross)
const lib = fresh()
const { router } = lib as unknown as { router: { worth: number; cost(p: number[]): number; leaps(p: number[]): number } }

/** 端末ごとの丸めの違いだけを許して、位置を比べる。 */
const samePlaces = (got: Int16Array, want: number[], label: string): void => {
  assert.equal(got.length, want.length, label)
  want.forEach((x, i) => assert.ok(Math.abs(got[i] - x) <= 1, `${label}: ${Math.floor(i / 3)} 番の星 ${got[i]} / ${x}`))
}
if (answers.forms) { // いろいろな形の銀河(渦巻・楕円・塊)
  const { b, galaxies, seats } = answers.forms
  readForms(new Uint8Array(Buffer.from(b, 'base64')), galaxies).forEach((form, g) => {
    const got = new Int16Array(form.n * 3)
    seatPositions(form, got)
    samePlaces(got, seats[g], `${g} 番の形`)
  })
}
if (answers.stars) {
  const order = byBrightness(magnitudes(indeg))
  const hall = new Hall(universe.galaxies, await inflate(await read('forms.bin')), order.subarray(0, head.first), await read('first.bin'), n)
  const seat = await read('seat.bin')
  assert.equal(seat.length, hall.at[universe.galaxies.length])
  const early = [...order.subarray(0, head.first)].map(id => [id, ...hall.local.subarray(id * 3, id * 3 + 3)])
  universe.galaxies.forEach((_, g) => hall.arrive(g, seat.subarray(hall.at[g], hall.at[g + 1])))
  samePlaces(hall.local, answers.stars, '星の位置')
  for (const [id, ...p] of early) assert.deepEqual(p, [...hall.local.subarray(id * 3, id * 3 + 3)], `${id} 番の星の、最初の席`)
  console.log(`星の位置: ${n} 件一致(うち最初から席にいる星 ${early.length})`)
}

const mid = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0
const report = (label, runs) => console.log(
  `${label}: ${runs.length} 件一致 / 要求 中央 ${mid(runs.map(r => r.asks))} 最大 ${Math.max(0, ...runs.map(r => r.asks))}`
  + ` / KB 中央 ${Math.round(mid(runs.map(r => r.bytes)) / 1e3)} 最大 ${Math.round(Math.max(0, ...runs.map(r => r.bytes)) / 1e3)}`
  + ` / ms 中央 ${Math.round(mid(runs.map(r => r.ms)))} 最大 ${Math.round(Math.max(0, ...runs.map(r => r.ms)))}`)

async function each(label, list, work) {
  const runs: { asks: number; bytes: number; ms: number }[] = []
  for (const x of list) {
    const before = { ...used }
    const t = performance.now()
    await work(x, label)
    runs.push({ asks: used.asks - before.asks, bytes: used.bytes - before.bytes, ms: performance.now() - t })
  }
  report(label, runs)
}

await each('検索', answers.search, async ([q, want]) => assert.deepEqual(await lib.search(q, 8), want, q))
{ // 入力欄に触れたときに目次を読んでおけば、検索で丸ごと読むのは、2 文字の組の見出し(小さい)だけになる
  const ready = fresh()
  await ready.openSearch()
  const before = whole.length
  for (const [q, want] of answers.search) assert.deepEqual(await ready.search(q, 8), want, q)
  assert.ok(whole.length - before <= 1, whole.slice(before).join())
}
await each('別名', answers.lookup, async ([q, want]) => {
  const got = await lib.lookup(q).then(b => b.id, () => null)
  assert.equal(got, want, q)
})
await each('銀河の題名', answers.titles, async ([g, want]) => {
  assert.deepEqual(await lib.titles(g), { from: 0, names: want })
  assert.deepEqual(await lib.titles(g, 3, 7), { from: 3, names: want.slice(3, 7) })
})

const place = r => JSON.stringify([r.id, r.title, r.galaxy, r.link, r.shared])
await each('関連記事', answers.article, async want => {
  const got = await lib.article(want.id)
  const { related: a, web: x, ...rest } = got
  const { related: b, web: y, ...rest2 } = want
  assert.deepEqual(rest, rest2)
  const score = new Map<number, number>(b.map(r => [r.id, r.score]))
  const least = Math.min(...b.map(r => r.score))
  assert.equal(a.length, b.length)
  for (const [i, r] of a.entries()) {
    assert.ok(Math.abs(r.score - b[i].score) < 0.0021, `${want.title}: 点数 ${r.score} と ${b[i].score}`)
    // 末尾の同点は、どちらの記事が入ってもよい。
    if (!score.has(r.id)) assert.ok(Math.abs(r.score - least) < 0.0021, `${want.title}: ${r.title}`)
  }
  const mine = a.map(place).sort()
  if (a.every(r => score.has(r.id))) {
    assert.deepEqual(mine, b.map(place).sort(), want.title)
    const pairs = (rel, web) => web.map(p => p.map(k => rel[k].id).sort((s, t) => s - t).join()).sort()
    assert.deepEqual(pairs(a, x), pairs(b, y))
  }
})

const ids = o => o.stops.map(s => s.id)
const better = { near: 0, same: 0 }
type Run = { asks: number; bytes: number; ms: number }
const nearRuns: Run[] = []
const otherRuns: Run[] = []
async function timed<T>(runs: Run[], work: () => Promise<T>): Promise<T> {
  const before = { ...used }
  const t = performance.now()
  const v = await work()
  runs.push({ asks: used.asks - before.asks, bytes: used.bytes - before.bytes, ms: performance.now() - t })
  return v
}
const firstRuns: Run[] = []
await each('航路(すべて)', answers.routes, async ([a, b, want]) => {
  // 2 歩先の表を必ず使う場合と、手間を見て決める場合(小さな宇宙では使わない)の両方を試す。
  router.worth = router.worth ? 0 : 100
  const bare: number[][] = []
  const first = await timed(firstRuns, () => lib.routes(a, b, undefined, ([o]) => bare.push(ids(o)))).catch(e => {
    if (want.length) throw e
    return []
  })
  assert.deepEqual(bare, first.map(ids))
  if (!want.length) return assert.equal(first.length, 0)
  assert.deepEqual(first.map(o => o.key), ['short'])
  const partial: number[] = []
  const others = await timed(otherRuns, () => lib.others(a, b, ids(first[0]), o => partial.push(o.length)))
  assert.deepEqual(partial, others.map((_, i) => i + 1))
  const got = [...first, ...others]
  const near = want.find(o => o.key === 'near')
  const show = `${want[0].stops[0].title} → ${want[0].stops.at(-1).title}`
  for (const key of ['short', 'alt1', 'alt2', 'quiet']) {
    const g = got.find(o => o.key === key)
    const w = want.find(o => o.key === key)
    // 片方に無いのは、ほかの道と同じになって省かれた場合だけ。
    if (!g || !w) {
      const [one, others] = g ? [g, want] : [w, got]
      if (one) assert.ok(others.some(o => ids(o).join() === ids(one).join()), `${show}: ${key}`)
      continue
    }
    assert.equal(g.stops.length, w.stops.length, `${show}: ${key} の歩数`)
    assert.ok(Math.abs(router.cost(ids(g)) - router.cost(ids(w))) < 1e-6, `${show}: ${key} の重み`)
    if (ids(g).join() === ids(w).join()) assert.deepEqual(g, w)
  }
  const mine = await timed(nearRuns, () => lib.near(a, b, got.map(ids)))
  const leaps = (o: { key: string }[]) => Math.min(...o.map(ids).filter(p => p.length > 2).map(p => router.leaps(p)))
  const x = leaps(mine ? [...got, mine] : got)
  const y = leaps(near ? [...want, near] : want)
  assert.ok(!(x > y + 1e-6), `${show}: 話題をつたう道 ${x} > ${y}`)
  if (mine) assert.equal(new Set(ids(mine)).size, mine.stops.length)
  better[x < y - 1e-6 ? 'near' : 'same']++
})
{ // ひとまとまりを使い切ったら、次に頼まれる前に続きを読み始める
  const ready = fresh()
  const reads = () => whole.filter(f => f.startsWith('trips.')).length
  const before = reads()
  await ready.trip()
  assert.equal(reads(), before + 1)
  const { trips } = ready as unknown as { trips: Promise<unknown[]> }
  for (let left = (await trips).length; left > 0; left--) await ready.trip()
  assert.equal(reads(), before + 2)
}
const trips = await Promise.all(Array.from({ length: 80 }, () => lib.trip()))
await each('解いてある航路', trips, async options => {
  const [first] = options
  const [a, b] = [first.stops[0].id, first.stops.at(-1).id]
  assert.equal(first.key, 'short')
  const [found] = await lib.routes(a, b)
  assert.ok(Math.abs(router.cost(ids(first)) - router.cost(ids(found))) < 1e-6, `${a} → ${b}`)
  for (const o of options) {
    assert.deepEqual([o.stops[0].id, o.stops.at(-1).id], [a, b])
    const stops = await lib.stops(ids(o))
    assert.deepEqual(stops.map(s => ({ ...s, links: undefined, quote: undefined })), o.stops.map(s => ({ ...s, links: undefined, quote: undefined })))
    // 一文は最短の道だけ、2 番目の駅から付く(中身は test_site.py の作り物)。
    o.stops.forEach((s, k) => assert.deepEqual(s.quote, o === first && k > 0
      ? { before: `${o.stops[k - 1].id}から`, word: String(s.id), after: 'へ。', section: '節' } : undefined))
  }
})
assert.ok(trips.some(o => o.length > 1), '道が 2 つ以上ある、解いてある航路が 1 件も無い')
assert.ok(used.two > 0, '2 歩先の表を使う航路が 1 件も無い')
console.log(`2 歩先の表を読んだ回数: ${used.two}`)
report('最短の道', firstRuns)
report('別の道', otherRuns)
report('話題をつたう道', nearRuns)
console.log(`話題をつたう道: サーバと同じ良さ ${better.same} / サーバより良い ${better.near}`)
