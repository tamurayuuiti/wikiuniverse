// src/data/wiki.ts
// Wikipedia から記事の要約と画像を取得する(記事を開いたときだけ)。
//
// 注意:
// - 外部への通信はここの要約と画像(Wikimedia)、航路の理由(reason.ts)だけ。取得できなくても
//   ビューアの機能はすべて使える(要約が出ないだけ)。

export interface Summary {
  extract: string
  image?: string
}

const cache = new Map<string, Promise<Summary | null>>()

export function wikiUrl(title: string): string {
  return `https://ja.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`
}

export function fetchSummary(title: string): Promise<Summary | null> {
  let p = cache.get(title)
  if (!p) {
    const slug = encodeURIComponent(title.replace(/ /g, '_'))
    p = fetch(`https://ja.wikipedia.org/api/rest_v1/page/summary/${slug}`)
      .then(async res => {
        if (!res.ok) return null
        const j = (await res.json()) as { extract?: string; thumbnail?: { source?: string } }
        return j.extract ? { extract: j.extract, image: j.thumbnail?.source } : null
      })
      .catch(() => null)
    cache.set(title, p)
    if (cache.size > 200) cache.delete(cache.keys().next().value as string)
  }
  return p
}
