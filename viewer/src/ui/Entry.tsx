// src/ui/Entry.tsx
// 入口: 星図(記事をさがす)と航路(2 つの記事をつなぐ)の切り替えと、それぞれの入力。
//
// 注意:
// - 最初の画面では中央に、旅が始まると左上に置く(置き場所は index.css)。

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Brief } from '@/data/api'
import { api } from '@/data/api'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import { PAIRS } from '@/data/pairs'
import { useStore } from '@/state/store'
import { aimArticle, aimFrom, aimTo, foresee, openArticle, openPair, resumeRoute, setEnd, setMode, surprise, swapEnds } from '@/state/voyage'
import { About } from './About'
import { Finder } from './Finder'

const tone = (color?: string): CSSProperties => ({ '--c': color ?? 'transparent' }) as CSSProperties

/** 最初の画面。 */
export function Welcome({ atlas }: { atlas: Atlas }) {
  const mode = useStore(s => s.mode)
  return (
    <div className="welcome">
      <h1>wikiuniverse</h1>
      <p>{mode === 'map'
        ? `光のひとつぶが、ウィキペディアの記事ひとつ。${atlas.meta.n_articles.toLocaleString('ja-JP')} の星があります。`
        : '記事から記事へ、本文のリンクだけをたどって旅をします。遠く見える記事どうしも、たいていは数回で着きます。'}
      </p>
      <Entry atlas={atlas} />
      {mode === 'map' ? <Stars atlas={atlas} /> : <Pairs />}
      <About atlas={atlas} />
    </div>
  )
}

export function Entry({ atlas }: { atlas: Atlas }) {
  const mode = useStore(s => s.mode)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== '/' || e.target instanceof HTMLInputElement) return
      e.preventDefault()
      const all = [...(root.current?.querySelectorAll('input') ?? [])]
      ;(all.find(x => !x.value) ?? all[0])?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="entry" ref={root}>
      <div className="tabs" role="group" aria-label="使い方">
        <button aria-pressed={mode === 'map'} onClick={() => setMode('map')}>星図</button>
        <button aria-pressed={mode === 'route'} onClick={() => setMode('route')}>航路</button>
      </div>
      {mode === 'map' ? (
        <div className="box">
          <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
            <circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <path d="M13 13l4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          <Finder label="記事をさがす" placeholder="記事をさがす" onPick={b => void openArticle(b)} onAim={aimArticle} />
          <kbd>/</kbd>
        </div>
      ) : <Planner atlas={atlas} />}
    </div>
  )
}

/** 航路の両端。欄に書いても、宇宙の星を押しても決められる。 */
function Planner({ atlas }: { atlas: Atlas }) {
  const from = useStore(s => s.from)
  const to = useStore(s => s.to)
  const kind = useStore(s => s.scene.kind)
  const started = useStore(s => s.started)
  const a = useRef<HTMLInputElement>(null)
  const b = useRef<HTMLInputElement>(null)

  // 片方だけ決まったら、もう片方を尋ねる。
  useEffect(() => {
    if (from && !to) b.current?.focus()
    else if (to && !from) a.current?.focus()
  }, [from, to])

  const color = (x: Brief | null): string | undefined => (x ? fieldOf(atlas, x.galaxy).color : undefined)
  return (
    <>
      <div className="box ends">
        <label className="end" style={tone(color(from))}>
          <i /><Finder inputRef={a} label="出発地" placeholder="どこから" value={from} onPick={x => setEnd('from', x)} onAim={aimFrom} />
        </label>
        <label className="end" style={tone(color(to))}>
          <i /><Finder inputRef={b} label="目的地" placeholder="どこへ" value={to} onPick={x => setEnd('to', x)} onAim={aimTo} />
        </label>
        <button className="swap" onClick={swapEnds} disabled={!from && !to} title="出発地と目的地を入れ替える" aria-label="出発地と目的地を入れ替える">
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <path d="M6.5 3v13M3.5 13l3 3.2 3-3.2M13.5 17V4M10.5 7l3-3.2 3 3.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      {started && kind !== 'route' && (from && to
        ? <button className="hint link" onClick={resumeRoute}>この航路へ戻る</button>
        : <p className="hint">星を押しても選べます</p>)}
    </>
  )
}

function Stars({ atlas }: { atlas: Atlas }) {
  const [picks, setPicks] = useState<Brief[]>([])
  useEffect(() => {
    let live = true
    api.picks(5).then(v => live && setPicks(v)).catch(() => undefined)
    return () => {
      live = false
    }
  }, [])
  return (
    <div className="chips">
      {picks.map(p => (
        <button key={p.id} style={tone(fieldOf(atlas, p.galaxy).color)} onClick={() => void openArticle(p)}>
          <i />{p.title}
        </button>
      ))}
    </div>
  )
}

function Pairs() {
  const [show] = useState(() => [...PAIRS].sort(() => Math.random() - 0.5).slice(0, 3))
  useEffect(() => foresee(show.flat()), [show])
  return (
    <div className="chips">
      {show.map(([x, y]) => (
        <button key={x} onClick={() => void openPair(x, y)}>{x}<span className="to">→</span>{y}</button>
      ))}
      <button onClick={() => void surprise()}>おまかせ</button>
    </div>
  )
}
