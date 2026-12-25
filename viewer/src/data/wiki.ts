// src/data/wiki.ts
// Wikipedia から記事の要約と画像を取得する(開いた記事と、次に行く記事の分だけ)。
//
// 注意:
// - 外部への通信はここの要約と画像(Wikimedia)、航路の理由(reason.ts)だけ。取得できなくても
//   ビューアの機能はすべて使える(要約が出ないだけ)。

export interface Summary {
  extract: string
  image?: string
}

export const LICENSE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/deed.ja'

const cache = new Map<string, Promise<Summary | null>>()

export function wikiUrl(title: string): string {
  return `https://ja.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`
}

/** 画像の URL → 作者とライセンスの載っているページ(読み取れなければ null)。 */
export function imagePage(src: string): string | null {
  // …/wikipedia/commons/thumb/a/ab/<ファイル名>/320px-<ファイル名> か、thumb の無い形
  const m = /^https:\/\/(?:upload|thumb)\.wikimedia\.org\/wikipedia\/[^/]+\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)/.exec(src)
  return m && `https://ja.wikipedia.org/wiki/${encodeURIComponent('ファイル')}:${m[1]}`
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

/** 次に行く記事の要約と画像を、先に読んでおく。 */
export async function glance(title: string): Promise<void> {
  const s = await fetchSummary(title)
  if (s?.image) new Image().src = s.image
}
