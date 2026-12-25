// src/data/api.ts
// 問い合わせの型と呼び出し。答えるのは python -m wu serve か、静的サイト版では
// ブラウザの中の計算(data/site/)。画面はどちらでも同じ api を使う。
//
// 注意:
// - 記事はすべて星番号(id)で受け渡しする。星番号は出版のたびに変わりうるため、
//   URL など長く残る場所にはタイトルを使い、lookup で解決する。

import type { Reason } from './reason'
import { siteApi } from './site/client'

export interface Brief {
  id: number
  title: string
  galaxy: number
}

export interface SearchHit extends Brief {
  /** 別名(リダイレクト)で見つかったときの、入力された名前。 */
  via?: string
}

export interface Related extends Brief {
  score: number
  link: 'both' | 'out' | 'in' | 'none'
  shared: string[]
}

export interface Article extends Brief {
  out: number
  in: number
  mutual: number
  related: Related[]
  /** 関連記事どうしのリンク(related の添字の組)。 */
  web: [number, number][]
  /** 実際のリンク先(星番号)。 */
  links: number[]
}

export interface Stop extends Brief {
  /** 前の駅の記事も、互いに言及しているか。 */
  mutual?: boolean
  /** この記事から出ているリンクの総数と、そのうち名の知れた行き先。 */
  out: number
  /** 解いてある航路(trip)では、旅に出て stops で読むまで無い。 */
  links?: number[]
  /** 前の駅の本文で、この記事に触れている一文(解いてある航路の最短の道だけ。無ければ reason.ts で読む)。 */
  quote?: Reason
}

export interface Option {
  /** short 最短 / alt* 別の道 / near 話題をつたう / quiet 有名な記事を通らない */
  key: string
  stops: Stop[]
}

export interface Plan {
  from: Brief
  to: Brief
  options: Option[]
  /** 最短の道がまだ分からない: 探している途中か、探せなかった(options は両端だけの仮のもの)。 */
  yet?: 'seeking' | 'lost'
  /** 道は決まったが、途中の駅の題名とリンクの数がまだ届いていない(題名は空)。 */
  unnamed?: boolean
  /** 別の道を探したか(静的サイト版だけ。サーバは最初からすべての道を返す)。 */
  others?: 'unasked' | 'seeking' | 'done'
  /** 話題をつたう道まで、すべて調べてある(静的サイト版の、解いてある航路)。 */
  full?: boolean
}

export interface Api {
  /** early には、答えがそろう前に分かっている分を渡す(静的サイト版だけ)。 */
  search: (q: string, signal?: AbortSignal, early?: (hits: SearchHit[]) => void) => Promise<SearchHit[]>
  article: (id: number, signal?: AbortSignal) => Promise<Article>
  lookup: (title: string) => Promise<Brief>
  /** 銀河の中の番号(有名な順)が from 以上 to 未満の題名。サーバは、いつも全部を返す。 */
  titles: (galaxy: number, from: number, to: number) => Promise<{ from: number; names: string[] }>
  brief: (id: number) => Promise<Brief>
  /**
   * 道の一覧。静的サイト版では最短の道だけを返し(ほかの道は読む量が多いので、others と near で探す)、
   * 駅の題名を読む前に、題名の無い道を early へ渡す。
   */
  routes: (from: number, to: number, signal?: AbortSignal, early?: (o: Option[]) => void) => Promise<Option[]>
  /** 別の道と、有名な記事を通らない道。first = 最短の道。見つかるたびに、そこまでの一覧を found へ渡す。 */
  others?: (from: number, to: number, first: number[], found: (o: Option[]) => void, signal: AbortSignal) => Promise<Option[]>
  /** 話題をつたう道を探す。known より良い道が無ければ null。サーバは routes で一緒に返す。 */
  near?: (from: number, to: number, known: number[][]) => Promise<Option | null>
  /** known = 名の知れた記事だけから(サーバだけ。静的サイト版は trip を使う)。 */
  picks: (n: number, known?: boolean) => Promise<Brief[]>
  /** 書き出しのときに解いてある、名の知れた 2 記事の間の航路をひとつ(静的サイト版だけ)。 */
  trip?: () => Promise<Option[]>
  /** 道の駅を、名の知れた行き先つきで読む(静的サイト版だけ)。 */
  stops?: (path: number[]) => Promise<Stop[]>
  /** この記事を出発地とする航路に要るものを、先に読んでおく(静的サイト版だけ)。 */
  prepare?: (from: number) => void
  /** 検索の目次を、先に読んでおく(静的サイト版だけ)。 */
  openSearch?: () => void
}

async function call<T>(path: string, params: Record<string, string | number>, signal?: AbortSignal): Promise<T> {
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
  const res = await fetch(`/api/${path}?${q}`, { signal })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? 'サーバに接続できません(python -m wu serve を起動してください)')
  }
  return (await res.json()) as T
}

const serverApi: Api = {
  search: (q, signal) => call('search', { q, limit: 8 }, signal),
  article: (id, signal) => call('article', { id }, signal),
  lookup: title => call('lookup', { title }),
  titles: async galaxy => ({ from: 0, names: await call('titles', { galaxy }) }),
  brief: id => call('brief', { id }),
  routes: (from, to, signal) => call('routes', { from, to }, signal),
  picks: (n, known = false) => call('picks', { n, known: known ? 1 : 0 }),
}

export const api: Api = import.meta.env.MODE === 'site' ? siteApi : serverApi
