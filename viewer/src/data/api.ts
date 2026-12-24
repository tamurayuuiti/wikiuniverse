// src/data/api.ts
// 問い合わせ API(python -m wu serve)の型と呼び出し。
//
// 注意:
// - 記事はすべて星番号(id)で受け渡しする。星番号は出版のたびに変わりうるため、
//   URL など長く残る場所にはタイトルを使い、lookup で解決する。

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
  links: number[]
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

export const api = {
  search: (q: string, signal?: AbortSignal) => call<SearchHit[]>('search', { q, limit: 8 }, signal),
  article: (id: number) => call<Article>('article', { id }),
  lookup: (title: string) => call<Brief>('lookup', { title }),
  titles: (galaxy: number) => call<string[]>('titles', { galaxy }),
  brief: (id: number) => call<Brief>('brief', { id }),
  routes: (from: number, to: number) => call<Option[]>('routes', { from, to }),
  picks: (n: number, known = false) => call<Brief[]>('picks', { n, known: known ? 1 : 0 }),
}
