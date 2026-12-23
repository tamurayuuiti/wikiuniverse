// src/ui/Hud.tsx
// 画面の縁の道具: 導入・分野の凡例・足あと・操作・吹き出し・お知らせ。

import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Brief } from '@/data/api'
import { api } from '@/data/api'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import { useStore } from '@/state/store'
import { clearFields, goHome, openArticle, surprise, toggleBare, toggleField } from '@/state/voyage'

const tone = (color: string): CSSProperties => ({ '--c': color }) as CSSProperties

/** 最初の画面にだけ出す、題と行き先の提案。 */
export function Welcome({ atlas }: { atlas: Atlas }) {
  const [picks, setPicks] = useState<Brief[]>([])
  useEffect(() => {
    let live = true
    api.picks(5).then(v => live && setPicks(v)).catch(() => undefined)
    return () => {
      live = false
    }
  }, [])
  return (
    <div className="welcome">
      <h1>wikiuniverse</h1>
      <p>光のひとつぶが、ウィキペディアの記事ひとつ。<br />{atlas.meta.n_articles.toLocaleString('ja-JP')} の星があります。</p>
      <div className="chips">
        {picks.map(p => (
          <button key={p.id} style={tone(fieldOf(atlas, p.galaxy).color)} onClick={() => void openArticle(p.id)}>
            <i />{p.title}
          </button>
        ))}
      </div>
    </div>
  )
}

export function Legend({ atlas }: { atlas: Atlas }) {
  const on = useStore(s => s.fields)
  const kind = useStore(s => s.scene.kind)
  if (kind !== 'universe') return null // しぼり込みは全体を眺めるときだけ
  return (
    <div className="legend" role="group" aria-label="分野でしぼる">
      {atlas.fields.map((f, i) => (
        <button key={f.key} style={tone(f.color)} aria-pressed={on.has(i)}
                className={on.size && !on.has(i) ? 'off' : ''} onClick={() => toggleField(i)}>
          <i />{f.name}
        </button>
      ))}
      {on.size > 0 && <button className="all" onClick={clearFields}>すべて表示</button>}
    </div>
  )
}

export function Dock({ atlas }: { atlas: Atlas }) {
  const trail = useStore(s => s.trail)
  const scene = useStore(s => s.scene)
  const now = scene.kind === 'article' ? scene.article.id : -1
  return (
    <div className="dock">
      <div className="tools">
        <button onClick={() => goHome()} disabled={scene.kind === 'universe'}>宇宙全体</button>
        <button onClick={() => void surprise()}>どこかへ</button>
        <button onClick={toggleBare}>表示を消す</button>
      </div>
      {trail.length > 1 && (
        <nav className="trail" aria-label="足あと">
          {trail.slice(-7).map(t => (
            <button key={t.id} style={tone(fieldOf(atlas, t.galaxy).color)}
                    aria-current={t.id === now ? 'page' : undefined} onClick={() => void openArticle(t.id)}>
              <i /><span>{t.title}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  )
}

export function Tip({ atlas }: { atlas: Atlas }) {
  const h = useStore(s => s.hover)
  const scene = useStore(s => s.scene)
  const origin = useStore(s => s.origin)
  if (!h || h.x < 0) return null
  let title: string
  let note: string
  if (h.kind === 'node') {
    const r = scene.kind === 'article' ? scene.article.related[h.index] : undefined
    if (!r) return null
    title = r.title
    note = r.shared.length ? `共通: ${r.shared.join('、')}` : atlas.galaxies[r.galaxy].label
  } else if (h.kind === 'star') {
    title = h.title ?? '…'
    note = atlas.galaxies[h.gal].label
  } else {
    const g = atlas.galaxies[h.gal]
    title = g.label
    note = `${g.n.toLocaleString('ja-JP')} 記事の銀河`
  }
  const left = h.x > window.innerWidth - 300
  const up = h.y > window.innerHeight - 110
  return (
    <div className="tip" style={{
      left: h.x + (left ? -14 : 16), top: h.y + (up ? -14 : 18),
      transform: `translate(${left ? '-100%' : '0'}, ${up ? '-100%' : '0'})`,
    }}>
      <b>{title}</b><span>{origin && h.kind !== 'galaxy' ? 'ここを行き先にする' : note}</span>
    </div>
  )
}
