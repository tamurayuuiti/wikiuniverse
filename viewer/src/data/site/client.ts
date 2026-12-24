// src/data/site/client.ts
// 静的サイト版の入口: 宇宙の読み込みと、計算スレッドへの問い合わせ。
//
// 注意:
// - 星は明るい順に届く。最初の区切りだけで宇宙を見せ、残りは眺めている間に読む。
//   場所が要る答え(記事・航路)は、全部の星が届くまで待ってから返す。
// - 届くのは位置の上位バイトだけで、下位バイトは近くで見る銀河の分を後から読む
//   (いつ読むかは、画面上のずれを見て space/engine.ts が決める)。

import type { Api, Article } from '../api.ts'
import { SCHEMA_VERSION, UNPLACED, byBrightness, galaxyOf } from '../atlas.ts'
import type { Atlas, Galaxy, Universe } from '../atlas.ts'
import { inflate } from './codec.ts'
import { parseIndeg } from './graph.ts'
import { FORMAT } from './library.ts'
import type { Head } from './library.ts'
import { get, reader } from './net.ts'
import type { Read } from './shelf.ts'
import type { Answer, Ask, Method } from './worker.ts'

/** 間の星がこの数までの銀河は、間も含めて 1 回で読む。 */
const FINE_GAP = 1000
const RETRY_MS = 10_000

let worker: Worker | null = null
let placed: Promise<void> = Promise.resolve()
/** 記事の星の、細かい位置まで分かるのを待つ。 */
let settle: (id: number) => Promise<void> = () => Promise.resolve()
let count = 0
const waiting = new Map<number, { done: (v: unknown) => void; fail: (e: Error) => void; part?: (v: unknown) => void }>()

/** 計算スレッドの準備(最初の表示を待たせないよう、画面が出てからも続く)。 */
let ready: Promise<void> = Promise.resolve()

/** 計算スレッドへ送る。準備が済むまでは順に待たせる。 */
const post = (m: Ask): Promise<void> => ready.then(() => worker?.postMessage(m))

function ask<T>(method: Method, args: unknown[], signal?: AbortSignal, part?: (v: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = ++count
    waiting.set(id, { done: v => resolve(v as T), fail: reject, part: part as (v: unknown) => void })
    signal?.addEventListener('abort', () => {
      if (!waiting.delete(id)) return
      post({ cancel: id }).catch(() => undefined)
      reject(new DOMException('取り消されました', 'AbortError'))
    }, { once: true })
    post({ id, method, args }).catch((e: Error) => {
      waiting.delete(id)
      reject(e)
    })
  })
}

function answer(e: MessageEvent<Answer>): void {
  const m = e.data
  const w = waiting.get(m.id)
  if (!w) return
  if ('part' in m) {
    w.part?.(m.part)
    return
  }
  waiting.delete(m.id)
  if ('error' in m) w.fail(new Error(m.error))
  else w.done(m.value)
}

/** 明るさ(wu/atlas/build.py の mag と同じ式)。 */
export function magnitudes(indeg: Int32Array): Uint8Array {
  let max = 0
  for (let i = 0; i < indeg.length; i++) if (indeg[i] > max) max = indeg[i]
  const top = Math.log2(2 + max)
  const of = (d: number): number => Math.round((255 * Math.log2(1 + d)) / top)
  const small = Uint8Array.from({ length: 1024 }, (_, d) => of(d)) // ほとんどの記事はここで引ける
  const out = new Uint8Array(indeg.length)
  for (let i = 0; i < out.length; i++) out[i] = indeg[i] < 1024 ? small[indeg[i]] : of(indeg[i])
  return out
}

/** 明るい順の from 番目からの星の、およその位置を書き込む(上位バイト x,y,z。下位は中央の値とみなす)。 */
export function placeStars(local: Int16Array, order: Uint32Array, from: number, b: Uint8Array): void {
  const n = b.length / 3
  for (let i = 0; i < n; i++) {
    const id = order[from + i]
    for (let k = 0; k < 3; k++) local[id * 3 + k] = (b[k * n + i] << 8) | 128
  }
}

/** 記事 start から続く星の位置を、下位バイト(1 記事 3 バイト)で仕上げる。 */
export function refineStars(local: Int16Array, start: number, b: Uint8Array): void {
  for (let i = 0; i < b.length; i++) local[start * 3 + i] = (local[start * 3 + i] & ~255) | b[i]
}

/** 近くで見る銀河の、細かい位置を読む係。 */
function refiner(read: Read, galaxies: Galaxy[], local: Int16Array, tell: (gal: number) => void) {
  const known = new Map<number, Promise<void>>()
  const fetchRun = (run: number[]): void => {
    const from = galaxies[run[0]].start
    const last = galaxies[run[run.length - 1]]
    const work = Promise.all([read('fine.bin', from * 3, (last.start + last.n) * 3), placed]).then(([b]) => {
      for (const i of run) {
        const { start, n } = galaxies[i]
        refineStars(local, start, b.subarray((start - from) * 3, (start - from + n) * 3))
        tell(i)
      }
    })
    for (const i of run) known.set(i, work)
    // 読めなくてもおよその位置で使える。間をおいて、次に要るときにやり直す。
    work.catch(() => setTimeout(() => run.forEach(i => known.delete(i)), RETRY_MS))
  }
  return async (gals: Iterable<number>): Promise<void> => {
    const want = [...new Set(gals)].sort((a, b) => a - b)
    let run: number[] = []
    for (const i of want) {
      if (known.has(i)) continue
      const last = galaxies[run[run.length - 1]]
      if (last && galaxies[i].start - (last.start + last.n) > FINE_GAP) {
        fetchRun(run)
        run = []
      }
      run.push(i)
    }
    if (run.length) fetchRun(run)
    await Promise.all(want.map(i => known.get(i)))
  }
}

export async function loadSite(onProgress: (p: number) => void): Promise<Atlas> {
  if (!('DecompressionStream' in window)) throw new Error('このブラウザは古いため表示できません。新しい版に更新してお試しください')
  const res = await get('site.json', { cache: 'no-cache' }, 'データがありません(python -m wu run site で生成)')
  const head = (await res.json()) as Head
  if (head.format !== FORMAT) throw new Error(`データ形式 ${head.format} には対応していません(対応: ${FORMAT})`)
  const base = new URL(`d/${head.version}/`, document.baseURI).href
  const read = reader(base)
  let steps = 0
  const step = <T>(p: Promise<T>): Promise<T> => p.then(v => {
    onProgress(++steps / 3)
    return v
  })
  const cross = read('cross.bin').then(inflate)
  cross.catch(() => undefined) // 失敗は、計算が要る問い合わせのときに伝える
  const [u, degrees, first] = await Promise.all([
    step(read('universe.json').then(b => JSON.parse(new TextDecoder().decode(b)) as Universe)),
    step(read('indeg.bin').then(inflate)),
    step(read('pos.0.bin').then(inflate)),
  ])
  if (u.meta.schema_version !== SCHEMA_VERSION) {
    throw new Error(`データ形式 ${u.meta.schema_version} には対応していません(対応: ${SCHEMA_VERSION})`)
  }
  const n = u.meta.n_articles
  const indeg = parseIndeg(degrees, n)
  const mag = magnitudes(indeg)
  const order = byBrightness(mag)
  const local = new Int16Array(n * 3).fill(UNPLACED)
  placeStars(local, order, 0, first)

  worker?.terminate()
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = answer
  const places = u.galaxies.map(g => ({ start: g.start, n: g.n, macro: g.macro }))
  const to = worker
  ready = cross.then(cross => to.postMessage({ setup: { base, head, places, indeg, cross } } satisfies Ask))
  ready.catch(() => undefined)

  let shown = head.pos[1]
  let tell: (shown: number) => void = () => {}
  placed = (async () => {
    for (let k = 1; k + 1 < head.pos.length; k++) {
      placeStars(local, order, head.pos[k], await inflate(await read(`pos.${k}.bin`)))
      shown = head.pos[k + 1]
      tell(shown)
    }
  })()
  placed.catch(() => undefined) // 失敗は、場所が要る問い合わせのときに伝える
  let refined: (gal: number) => void = () => {}
  const refine = refiner(read, u.galaxies, local, gal => refined(gal))
  settle = id => refine([galaxyOf(u.galaxies, id)]).catch(() => undefined)
  return {
    ...u, meta: { ...u.meta, dump_date: head.dump_date }, local, mag, order, refine,
    onRefined: f => {
      refined = f
    },
    onPlaced: f => {
      tell = f
      f(shown)
    },
  }
}

const located = <T>(p: Promise<T>): Promise<T> => Promise.all([p, placed]).then(([v]) => v)

export const siteApi: Api = {
  search: (q, signal, early) => ask('search', [q, 8], signal, early),
  article: id => located(Promise.all([ask<Article>('article', [id]), settle(id)]).then(([a]) => a)),
  lookup: title => ask('lookup', [title]),
  titles: galaxy => ask('titles', [galaxy]),
  brief: id => ask('brief', [id]),
  picks: (n, known = false) => ask('picks', [n, known]),
  routes: (from, to) => located(ask('routes', [from, to])),
  others: (from, to, first, found, signal) => ask('others', [from, to, first], signal, found),
  near: (from, to, known) => located(ask('near', [from, to, known])),
}
