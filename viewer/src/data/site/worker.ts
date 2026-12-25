// src/data/site/worker.ts
// 検索・関連記事・航路の計算を、画面の描画を止めないよう別スレッドで行う。

import type { Place } from './graph.ts'
import { Library } from './library.ts'
import type { Head } from './library.ts'
import { reader } from './net.ts'

export interface Setup {
  base: string
  head: Head
  places: Place[]
  indeg: Int32Array
  cross: Uint8Array
}

export type Method = 'search' | 'article' | 'lookup' | 'titles' | 'brief' | 'routes' | 'others' | 'near' | 'picks' | 'trip' | 'stops' | 'warm' | 'prepare' | 'openSearch'

/** 画面 → 計算 */
export type Ask =
  | { setup: Setup }
  | { id: number; method: Method; args: unknown[] }
  | { cancel: number }

/** 計算 → 画面(part は途中までの結果) */
export type Answer = { id: number; value: unknown } | { id: number; part: unknown } | { id: number; error: string }

let library: Library | null = null
const active = new Set<number>()
const post = (a: Answer): void => self.postMessage(a)

function run(lib: Library, id: number, method: Method, args: unknown[]): Promise<unknown> {
  const live = (): void => {
    if (!active.has(id)) throw new Error('取り消されました')
  }
  const [a, b, c] = args
  switch (method) {
    case 'search': return lib.search(a as string, b as number, live, h => active.has(id) && post({ id, part: h }))
    case 'article': return lib.article(a as number, live)
    case 'lookup': return lib.lookup(a as string)
    case 'titles': return lib.titles(a as number, b as number, c as number)
    case 'brief': return lib.brief(a as number)
    case 'picks': return lib.picks(a as number)
    case 'trip': return lib.trip()
    case 'stops': return lib.stops(a as number[])
    case 'routes': return lib.routes(a as number, b as number, live, o => active.has(id) && post({ id, part: o }))
    case 'others': return lib.others(a as number, b as number, c as number[], o => active.has(id) && post({ id, part: o }), live)
    case 'warm': return lib.warm()
    case 'prepare': return lib.prepare(a as number)
    case 'openSearch': return lib.openSearch()
    case 'near': return lib.near(a as number, b as number, c as number[][], live)
  }
}

self.onmessage = (e: MessageEvent<Ask>): void => {
  const m = e.data
  if ('setup' in m) {
    const { base, head, places, indeg, cross } = m.setup
    library = new Library(reader(base), head, places, indeg, cross)
  } else if ('cancel' in m) active.delete(m.cancel)
  else if (library) {
    const { id } = m
    active.add(id)
    run(library, id, m.method, m.args).then(
      value => active.has(id) && post({ id, value }),
      (err: unknown) => active.has(id) && post({ id, error: err instanceof Error ? err.message : String(err) }),
    ).finally(() => active.delete(id))
  }
}
