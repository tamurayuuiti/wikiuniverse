// src/ui/Hud.tsx
// 画面の縁の道具: 分野の凡例・足あと・操作・吹き出し。

import { useEffect } from 'react'
import type { CSSProperties } from 'react'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import { useStore } from '@/state/store'
import { clearFields, goHome, openArticle, stock, surprise, toggleBare, toggleField } from '@/state/voyage'
import { About } from './About'

/** 最初の表示の読み込みが済むまで、「どこかへ」の用意を待つ時間(ms)。 */
const CALM = 3000

const tone = (color: string): CSSProperties => ({ '--c': color }) as CSSProperties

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
  const mode = useStore(s => s.mode)
  const started = useStore(s => s.started)
  const now = scene.kind === 'article' ? scene.article.id : -1
  useEffect(() => {
    const t = window.setTimeout(stock, CALM)
    return () => window.clearTimeout(t)
  }, [])
  return (
    <div className="dock">
      <div className="tools">
        <button onClick={() => goHome()}>宇宙全体</button>
        <button onClick={() => void surprise()}>{mode === 'map' ? 'どこかへ' : 'おまかせの航路'}</button>
        <button onClick={toggleBare}>表示を消す</button>
      </div>
      {trail.length > 1 && scene.kind !== 'route' && (
        <nav className="trail" aria-label="足あと">
          {trail.slice(-7).map(t => (
            <button key={t.id} style={tone(fieldOf(atlas, t.galaxy).color)}
                    aria-current={t.id === now ? 'page' : undefined} onClick={() => void openArticle(t)}>
              <i /><span>{t.title}</span>
            </button>
          ))}
        </nav>
      )}
      {started && scene.kind === 'universe' && <About atlas={atlas} />}
    </div>
  )
}

export function Tip({ atlas }: { atlas: Atlas }) {
  const h = useStore(s => s.hover)
  const scene = useStore(s => s.scene)
  const mode = useStore(s => s.mode)
  const asking = useStore(s => (s.from && !s.to ? 'ここを目的地にする' : 'ここを出発地にする'))
  if (!h || h.x < 0 || h.kind === 'stop') return null
  let title: string
  let note: string
  if (h.kind === 'node') {
    const r = scene.kind === 'article' ? scene.detail?.related[h.index] : undefined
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
      <b>{title}</b><span>{mode === 'route' && h.kind !== 'galaxy' ? asking : note}</span>
    </div>
  )
}
