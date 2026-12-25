// src/data/site/client.ts
// 静的サイト版の入口: 宇宙の読み込みと、計算スレッドへの問い合わせ。
//
// 注意:
// - 星の位置は届かない。銀河ごとの席の位置を計算し(seats.ts)、最初に席の分かる明るい星を
//   座らせ、ほかの星は空いた席に仮に置く。席の集まりは同じなので、眺めは最初から変わらない。
// - どの暗い星がどの席かは、近くで見る銀河の分を後から読む(いつ読むかは space/engine.ts が
//   決める)。答え(記事・航路)は席を待たずに返し、届いたら描く側が直す(onSeated)。

import type { Api } from '../api.ts'
import { SCHEMA_VERSION, byBrightness, galaxyOf } from '../atlas.ts'
import type { Atlas, Galaxy, Universe } from '../atlas.ts'
import { inflate } from './codec.ts'
import { parseIndeg } from './graph.ts'
import { FORMAT } from './library.ts'
import type { Head } from './library.ts'
import { get, reader } from './net.ts'
import { Seats, readForms, seatBits, seatPositions } from './seats.ts'
import type { Form } from './seats.ts'
import type { Read } from './shelf.ts'
import type { Answer, Ask, Method } from './worker.ts'

/** 間がこのバイト数までの銀河の席順は、間も含めて 1 回で読む。 */
const SEAT_GAP = 2000
/** 近くの銀河の席順を、1 度に読む数。 */
const SEAT_BATCH = 12
const RETRY_MS = 10_000

let worker: Worker | null = null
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

/** 全銀河の席と、そこに座る星。 */
export class Hall {
  /** 星番号順の位置(銀河の中心から。半径で割り 32767 倍)。 */
  readonly local: Int16Array
  /** 銀河 g の席順は、seat.bin の at[g] から at[g + 1] まで。 */
  readonly at: Uint32Array
  private readonly galaxies: Pick<Galaxy, 'start' | 'n' | 'kind'>[]
  private readonly forms: Form[]
  /** 銀河ごとの、席の分かっている星の数(星は有名な順なので、必ず先頭から続く)。 */
  private readonly known: Uint32Array

  /** bright = 明るい順の星番号、first = その席の番号を詰めたもの。 */
  constructor(galaxies: Pick<Galaxy, 'start' | 'n' | 'kind'>[], forms: Uint8Array, bright: Uint32Array, first: Uint8Array, n: number) {
    this.galaxies = galaxies
    this.forms = readForms(forms, galaxies)
    this.local = new Int16Array(n * 3)
    this.known = new Uint32Array(galaxies.length)
    this.at = new Uint32Array(galaxies.length + 1)
    galaxies.forEach((g, i) => {
      this.at[i + 1] = this.at[i] + Math.ceil((g.n * seatBits(g.n)) / 8)
    })
    const seat = new Int32Array(n)
    const from = new Seats(first)
    for (const id of bright) {
      const g = galaxyOf(galaxies, id)
      seat[id] = from.next(seatBits(galaxies[g].n))
      this.known[g]++
    }
    galaxies.forEach((g, i) => {
      const sit = seat.subarray(g.start, g.start + g.n)
      const taken = new Uint8Array(g.n)
      for (let k = 0; k < this.known[i]; k++) taken[sit[k]] = 1
      for (let k = this.known[i], s = 0; k < g.n; k++, s++) {
        while (taken[s]) s++
        sit[k] = s
      }
      this.sit(i, sit)
    })
  }

  settled(id: number): boolean {
    const g = galaxyOf(this.galaxies, id)
    return id - this.galaxies[g].start < this.known[g]
  }

  /** 銀河 g の席順が届いた。 */
  arrive(g: number, b: Uint8Array): void {
    const { n } = this.galaxies[g]
    const from = new Seats(b)
    this.known[g] = n
    this.sit(g, Int32Array.from({ length: n }, () => from.next(seatBits(n))))
  }

  /** 星を、割り当てられた席へ動かす。 */
  private sit(g: number, seat: Int32Array): void {
    const { start, n } = this.galaxies[g]
    const place = new Int16Array(n * 3)
    seatPositions(this.forms[g], place)
    for (let k = 0; k < n; k++) {
      for (let c = 0; c < 3; c++) this.local[(start + k) * 3 + c] = place[seat[k] * 3 + c]
    }
  }
}

/** 近くで見る銀河の、席順を読む係。 */
function usher(read: Read, hall: Hall, tell: (gal: number) => void): Required<Pick<Atlas, 'seat' | 'seatNear'>> {
  const { at } = hall
  const known = new Map<number, Promise<void>>()
  /** まだ頼んでいない、近くの銀河(近い順)。 */
  let line: number[] = []
  let busy = false
  const fetchRun = (run: number[]): void => {
    const from = at[run[0]]
    const work = read('seat.bin', from, at[run[run.length - 1] + 1]).then(b => {
      for (const i of run) {
        hall.arrive(i, b.subarray(at[i] - from, at[i + 1] - from))
        tell(i)
      }
    })
    for (const i of run) known.set(i, work)
    // 読めなくても仮の席で使える。間をおいて、次に要るときにやり直す。
    work.catch(() => setTimeout(() => run.forEach(i => known.delete(i)), RETRY_MS))
  }
  const fresh = (gals: Iterable<number>): number[] => [...new Set(gals)].filter(i => at[i + 1] > at[i] && !known.has(i))
  const fetchAll = (gals: number[]): Promise<unknown> => {
    const want = fresh(gals).sort((a, b) => a - b)
    let run: number[] = []
    for (const i of want) {
      if (run.length && at[i] - at[run[run.length - 1] + 1] > SEAT_GAP) {
        fetchRun(run)
        run = []
      }
      run.push(i)
    }
    if (run.length) fetchRun(run)
    return Promise.allSettled(want.map(i => known.get(i)))
  }
  const pump = async (): Promise<void> => {
    if (busy) return
    busy = true
    while ((line = fresh(line)).length) await fetchAll(line.splice(0, SEAT_BATCH))
    busy = false
  }
  return {
    seat: (gals, ahead = false) => {
      if (!ahead) line = []
      void fetchAll([...gals])
    },
    seatNear: gals => {
      line = [...gals]
      void pump()
    },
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
    onProgress(++steps / 4)
    return v
  })
  const cross = read('cross.bin').then(inflate)
  cross.catch(() => undefined) // 失敗は、計算が要る問い合わせのときに伝える
  const [u, degrees, forms, first] = await Promise.all([
    step(read('universe.json').then(b => JSON.parse(new TextDecoder().decode(b)) as Universe)),
    step(read('indeg.bin').then(inflate)),
    step(read('forms.bin').then(inflate)),
    step(read('first.bin')),
  ])
  if (u.meta.schema_version !== SCHEMA_VERSION) {
    throw new Error(`データ形式 ${u.meta.schema_version} には対応していません(対応: ${SCHEMA_VERSION})`)
  }
  const n = u.meta.n_articles
  const indeg = parseIndeg(degrees, n)
  const mag = magnitudes(indeg)
  const order = byBrightness(mag)
  const hall = new Hall(u.galaxies, forms, order.subarray(0, head.first), first, n)

  worker?.terminate()
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = answer
  const places = u.galaxies.map(g => ({ start: g.start, n: g.n, macro: g.macro }))
  const to = worker
  ready = cross.then(cross => to.postMessage({ setup: { base, head, places, indeg, cross } } satisfies Ask))
  ready.then(warm, () => undefined)

  let seated: (gal: number) => void = () => {}
  return {
    ...u, meta: { ...u.meta, dump_date: head.dump_date }, local: hall.local, mag, order,
    settled: id => hall.settled(id),
    ...usher(reader(base, true), hall, gal => seated(gal)),
    onSeated: f => {
      seated = f
    },
  }
}

/** 通信を控える設定か。 */
export const thrifty = (): boolean => (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true

/** 宇宙が見えた後、手が空いたら、最初のジャンプで要る目次(計約 0.3 MB)を読んでおく。 */
function warm(): void {
  if (thrifty()) return
  const go = (): void => {
    if (waiting.size) setTimeout(go, 1000)
    else ask('warm', []).catch(() => undefined) // 要るときに読み直す
  }
  setTimeout(go, 500)
}

export const siteApi: Api = {
  search: (q, signal, early) => ask('search', [q, 8], signal, early),
  article: (id, signal) => ask('article', [id], signal),
  lookup: title => ask('lookup', [title]),
  titles: (galaxy, from, to) => ask('titles', [galaxy, from, to]),
  brief: id => ask('brief', [id]),
  picks: n => ask('picks', [n]),
  trip: () => ask('trip', []),
  stops: path => ask('stops', [path]),
  routes: (from, to, signal, early) => ask('routes', [from, to], signal, early),
  others: (from, to, first, found, signal) => ask('others', [from, to, first], signal, found),
  near: (from, to, known) => ask('near', [from, to, known]),
  prepare: from => {
    if (!thrifty()) ask('prepare', [from]).catch(() => undefined)
  },
  openSearch: () => {
    if (!thrifty()) ask('openSearch', []).catch(() => undefined)
  },
}
