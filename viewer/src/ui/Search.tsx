// src/ui/Search.tsx
// 記事の検索(全記事が対象。別名でも見つかる)。
//
// 注意:
// - 日本語入力の変換を確定する Enter では、候補を決定しない。
// - 出発地を預かっている間は「行き先」の入力になる(voyage.choose が解釈する)。

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { SearchHit } from '@/data/api'
import { api } from '@/data/api'
import { fieldOf } from '@/data/atlas'
import { useStore } from '@/state/store'
import { choose, say, setOrigin } from '@/state/voyage'

export function Search() {
  const atlas = useStore(s => s.atlas)
  const origin = useStore(s => s.origin)
  const input = useRef<HTMLInputElement>(null)
  const timer = useRef(0)
  const flight = useRef<AbortController | null>(null)
  const answered = useRef('') // hits がどの入力への答えか
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [at, setAt] = useState(0)

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== '/' || e.target instanceof HTMLInputElement) return
      e.preventDefault()
      input.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (origin) input.current?.focus()
  }, [origin])

  const run = async (text: string): Promise<SearchHit[]> => {
    flight.current?.abort()
    const ctl = new AbortController()
    flight.current = ctl
    const found = await api.search(text, ctl.signal)
    answered.current = text
    setHits(found)
    setAt(0)
    return found
  }
  const report = (e: unknown): void => {
    if (e instanceof DOMException && e.name === 'AbortError') return
    say(e instanceof Error ? e.message : String(e))
  }
  const change = (text: string): void => {
    setQ(text)
    window.clearTimeout(timer.current)
    if (!text.trim()) {
      flight.current?.abort()
      setHits(null)
      return
    }
    timer.current = window.setTimeout(() => void run(text).catch(report), 90)
  }
  const pick = (h: SearchHit): void => {
    window.clearTimeout(timer.current)
    flight.current?.abort()
    setQ('')
    setHits(null)
    input.current?.blur()
    void choose(h.id)
  }
  const enter = async (): Promise<void> => {
    if (!q.trim()) return
    window.clearTimeout(timer.current)
    // 候補が最後の入力に追いついていなければ、引き直して先頭を選ぶ。
    const fresh = hits !== null && answered.current === q
    const h = fresh ? hits[at] : (await run(q))[0]
    if (h) pick(h)
  }
  const key = (e: KeyboardEvent): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const n = hits?.length ?? 0
    if (e.key === 'ArrowDown' && n) setAt((at + 1) % n)
    else if (e.key === 'ArrowUp' && n) setAt((at + n - 1) % n)
    else if (e.key === 'Enter') void enter().catch(report)
    else if (e.key === 'Escape') {
      if (q) change('')
      else {
        setOrigin(null)
        input.current?.blur()
      }
    } else return
    e.preventDefault()
  }

  return (
    <div className="search">
      {origin && (
        <div className="search-origin">
          <span><b>{origin.title}</b> から、どこへ?</span>
          <button onClick={() => setOrigin(null)}>やめる</button>
        </div>
      )}
      <div className="search-box">
        <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
          <circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M13 13l4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
        <input
          ref={input}
          value={q}
          onChange={e => change(e.target.value)}
          onKeyDown={key}
          placeholder={origin ? '行き先の記事' : '記事をさがす'}
          aria-label={origin ? '行き先の記事をさがす' : '記事をさがす'}
          role="combobox"
          aria-expanded={hits !== null}
          aria-controls="search-hits"
          aria-activedescendant={hits?.length ? `hit-${at}` : undefined}
          autoComplete="off"
          spellCheck={false}
        />
        {!q && <kbd>/</kbd>}
      </div>
      {hits && (
        <ul className="search-hits" id="search-hits" role="listbox">
          {hits.length === 0 && <li className="none">見つかりませんでした</li>}
          {hits.map((h, i) => (
            <li
              key={h.id}
              id={`hit-${i}`}
              role="option"
              aria-selected={i === at}
              onPointerMove={() => i !== at && setAt(i)}
              onClick={() => pick(h)}
            >
              <i style={{ background: atlas ? fieldOf(atlas, h.galaxy).color : undefined }} />
              <span className="t">{h.title}</span>
              <span className="s">{h.via ? `「${h.via}」の別名` : atlas?.galaxies[h.galaxy].label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
