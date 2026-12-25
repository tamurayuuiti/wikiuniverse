// src/ui/Finder.tsx
// 記事を 1 つ選ぶ入力欄(全記事が対象。別名でも見つかる)。検索と、航路の両端で使う。
//
// 注意:
// - 日本語入力の変換を確定する Enter では、候補を決定しない。
// - 選ばれている候補に少しとどまったら onAim で知らせる(決める前に、中身を読み始められる)。
// - value を渡すと、入力していない間はその題名を見せる(航路の両端)。

import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, Ref } from 'react'
import type { Brief, SearchHit } from '@/data/api'
import { api } from '@/data/api'
import { fieldOf } from '@/data/atlas'
import { useStore } from '@/state/store'
import { say } from '@/state/voyage'

/** 候補をこの時間(ms)選んだままなら、決めそうだとみなす。 */
const AIM = 150

interface Props {
  label: string
  placeholder: string
  value?: Brief | null
  onPick: (b: Brief) => void
  onAim: (b: Brief) => void
  inputRef?: Ref<HTMLInputElement>
}

export function Finder({ label, placeholder, value = null, onPick, onAim, inputRef }: Props) {
  const atlas = useStore(s => s.atlas)
  const list = useId()
  const timer = useRef(0)
  const flight = useRef<AbortController | null>(null)
  const answered = useRef('') // hits がどの入力への答えか
  const [typed, setTyped] = useState<string | null>(null) // null = 入力していない
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [at, setAt] = useState(0)
  const q = typed ?? ''
  const aim = hits?.[at]

  useEffect(() => {
    if (!aim) return
    const t = window.setTimeout(() => {
      if (answered.current === q) onAim(aim) // 書き足した後の、前の入力への候補は数えない
    }, AIM)
    return () => window.clearTimeout(t)
  }, [aim, q, onAim])

  const run = async (text: string): Promise<SearchHit[]> => {
    flight.current?.abort()
    const ctl = new AbortController()
    flight.current = ctl
    let shown: SearchHit[] = []
    const show = (found: SearchHit[]): void => {
      // 先に出した候補の並びが変わらなければ、選んでいる位置を保つ。
      const same = shown.length > 0 && shown.every((h, i) => h.id === found[i]?.id)
      shown = found
      answered.current = text
      setHits(found)
      if (!same) setAt(0)
    }
    const found = await api.search(text, ctl.signal, h => h.length > 0 && !ctl.signal.aborted && show(h))
    show(found)
    return found
  }
  const report = (e: unknown): void => {
    if (e instanceof DOMException && e.name === 'AbortError') return
    say(e instanceof Error ? e.message : String(e))
  }
  const stop = (): void => {
    window.clearTimeout(timer.current)
    flight.current?.abort()
    setHits(null)
  }
  const change = (text: string): void => {
    setTyped(text)
    window.clearTimeout(timer.current)
    if (!text.trim()) stop()
    else timer.current = window.setTimeout(() => void run(text).catch(report), 90)
  }
  const pick = (h: SearchHit): void => {
    stop()
    setTyped(null)
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    onPick({ id: h.id, title: h.title, galaxy: h.galaxy })
  }
  const enter = async (): Promise<void> => {
    if (!q.trim()) return
    window.clearTimeout(timer.current)
    // 候補が最後の入力に追いついていなければ、引き直して先頭を選ぶ。
    const fresh = hits !== null && answered.current === q
    const h = fresh ? hits[at] : (await run(q))[0]
    if (h) pick(h)
  }
  const key = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const n = hits?.length ?? 0
    if (e.key === 'ArrowDown' && n) setAt((at + 1) % n)
    else if (e.key === 'ArrowUp' && n) setAt((at + n - 1) % n)
    else if (e.key === 'Enter') void enter().catch(report)
    else if (e.key === 'Escape') {
      stop()
      if (q) setTyped(null)
      else e.currentTarget.blur()
    } else return
    e.preventDefault()
  }

  return (
    <div className="finder">
      <input
        ref={inputRef}
        value={typed ?? value?.title ?? ''}
        onChange={e => change(e.target.value)}
        onKeyDown={key}
        onFocus={e => {
          e.currentTarget.select()
          api.openSearch?.()
        }}
        onBlur={() => {
          // 端の入力は、選ばずに離れたら元の題名へ戻す。検索は書きかけを残す。
          stop()
          if (value) setTyped(null)
        }}
        placeholder={placeholder}
        aria-label={label}
        role="combobox"
        aria-expanded={hits !== null}
        aria-controls={list}
        aria-activedescendant={hits?.length ? `${list}-${at}` : undefined}
        autoComplete="off"
        spellCheck={false}
      />
      {hits && (
        <ul className="hits" id={list} role="listbox" onPointerDown={e => e.preventDefault()}>
          {hits.length === 0 && <li className="none">見つかりませんでした</li>}
          {hits.map((h, i) => (
            <li
              key={h.id}
              id={`${list}-${i}`}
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
