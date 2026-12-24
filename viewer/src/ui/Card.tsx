// src/ui/Card.tsx
// 案内の共通部品: 枠と、Wikipedia の冒頭文。

import { useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { Summary } from '@/data/wiki'
import { fetchSummary, wikiUrl } from '@/data/wiki'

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
  return (
    <div className="lead">
      {s?.image && <img src={s.image} alt="" />}
      {s && <p>{s.extract}</p>}
      <small>
        {s && '出典: ウィキペディア日本語版(CC BY-SA 4.0) ・ '}
        <a href={wikiUrl(title)} target="_blank" rel="noreferrer">記事を読む ↗</a>
      </small>
    </div>
  )
}
