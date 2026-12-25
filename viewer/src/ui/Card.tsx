// src/ui/Card.tsx
// 案内の共通部品: 枠と、Wikipedia の冒頭文。

import { useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { Summary } from '@/data/wiki'
import { LICENSE_URL, fetchSummary, imagePage, wikiUrl } from '@/data/wiki'

export function Card({ color, label, children }: { color: string; label: string; children: ReactNode }) {
  return (
    <aside className="panel" style={{ '--c': color } as CSSProperties} aria-label={label}>
      {children}
    </aside>
  )
}

/** Wikipedia から取った冒頭文(取れなければ記事へのリンクだけを出す)。 */
export function Lead({ title }: { title: string }) {
  const [s, setS] = useState<Summary | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void fetchSummary(title).then(v => live && setS(v))
    return () => {
      live = false
    }
  }, [title])
  if (s === undefined) return <div className="lead wait" aria-hidden="true" />
  // 作者とライセンスを示せない画像は出さない。
  const credit = s?.image ? imagePage(s.image) : null
  return (
    <div className={s ? 'lead' : 'lead none'}>
      {s?.image && credit && (
        <a className="pic" href={credit} target="_blank" rel="noreferrer" title="画像の作者とライセンスを見る">
          <img src={s.image} alt="画像の作者とライセンス" />
        </a>
      )}
      {s && <p>{s.extract}</p>}
      <small>
        {s && <>出典: ウィキペディア日本語版(<a href={LICENSE_URL} target="_blank" rel="noreferrer">CC BY-SA 4.0</a>) ・ </>}
        <a href={wikiUrl(title)} target="_blank" rel="noreferrer">記事を読む ↗</a>
        {credit && <> ・ <a href={credit} target="_blank" rel="noreferrer">画像の出典 ↗</a></>}
      </small>
    </div>
  )
}
