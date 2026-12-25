// src/ui/Route.tsx
// 航路の案内: 道の選択、駅の一覧、「なぜ繋がるのか」の一文、旅の途中の字幕。
//
// 注意:
// - 一文のために読む Wikipedia の本文は大きい(1 記事で 0.1〜0.4 MB)。触れられた区間と、
//   旅でこれから通る区間だけを読む。

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent } from 'react'
import type { Option, Stop } from '@/data/api'
import { api } from '@/data/api'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import type { Reason } from '@/data/reason'
import { fetchReason } from '@/data/reason'
import { LICENSE_URL } from '@/data/wiki'
import { stopsOf, useStore } from '@/state/store'
import type { RouteScene } from '@/state/store'
import { openArticle, openRoute, pickOption, seekNear, seekOthers, setPlaying, setPreview, visitStop } from '@/state/voyage'
import { Card, Lead } from './Card'

const tone = (color: string): CSSProperties => ({ '--c': color }) as CSSProperties

const NAMES: Record<string, string> = {
  short: '最短',
  alt1: '別の道',
  alt2: 'さらに別の道',
  near: '話題をつたう道',
  quiet: '有名な記事を通らない道',
}

/** カーソルがこの時間(ms)とどまったら、読みたいものとみなす(通り過ぎただけでは読まない)。 */
const DWELL = 150

type Found = { state: 'wait' | 'gone' | 'fail' } | { state: 'ok'; reason: Reason }

function useReason(from: string, to: string, wanted = true): Found {
  const key = `${from}\n${to}`
  const [got, setGot] = useState<{ key: string; found: Found } | null>(null)
  useEffect(() => {
    if (!wanted) return
    let live = true
    const put = (found: Found): void => {
      if (live) setGot({ key: `${from}\n${to}`, found })
    }
    fetchReason(from, to).then(
      r => put(r ? { state: 'ok', reason: r } : { state: 'gone' }),
      () => put({ state: 'fail' }),
    )
    return () => {
      live = false
    }
  }, [from, to, wanted])
  return got?.key === key ? got.found : { state: 'wait' }
}

function Quote({ r }: { r: Reason }) {
  return <q>{r.before}<mark>{r.word}</mark>{r.after}</q>
}

/** 駅と駅の間: 前の記事のどの文に、次の記事が出てくるか。soon = 旅でもうすぐ通る。 */
function Leg({ from, to, soon }: { from: Stop; to: Stop; soon: boolean }) {
  const [asked, setAsked] = useState(false)
  if (soon && !asked) setAsked(true)
  const f = useReason(from.title, to.title, asked)
  const box = useRef<HTMLDivElement>(null)
  const dwell = useRef(0)
  useEffect(() => () => clearTimeout(dwell.current), [])
  const enter = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse') dwell.current = window.setTimeout(() => setAsked(true), DWELL)
  }
  const ask = (): void => {
    setAsked(true)
    box.current?.focus({ preventScroll: true }) // 押したボタンは消えるので、焦点を引き継ぐ
  }
  return (
    <div className="leg" ref={box} tabIndex={-1} onPointerEnter={enter} onPointerLeave={() => clearTimeout(dwell.current)}>
      {!asked && <button onClick={ask}>なぜ繋がるのかを読む</button>}
      {f.state === 'ok' && <Quote r={f.reason} />}
      {asked && f.state === 'wait' && <span className="wait">本文を読んでいます</span>}
      {f.state === 'gone' && <span>いまの本文には見当たりません(データ取得後に書き換えられたようです)</span>}
      {f.state === 'fail' && <span>本文を読めませんでした</span>}
      <small>
        {f.state === 'ok' && f.reason.section && `「${f.reason.section}」の節 ・ `}
        {from.out.toLocaleString('ja-JP')} 本のリンクから{to.mutual && ' ・ 互いに言及'}
      </small>
    </div>
  )
}

const through = (o: Option): string =>
  o.stops.length > 2 ? o.stops.slice(1, -1).map(s => s.title).join(' → ') : '直接つながっています'

export function RouteCard({ atlas, scene }: { atlas: Atlas; scene: RouteScene }) {
  const playing = useStore(s => s.playing)
  const { plan, pick, at } = scene
  const stops = stopsOf(scene)
  const here = at >= 0 ? stops[at] : null
  const end = at === stops.length - 1
  const nearable = api.near !== undefined && !plan.full && !plan.options.some(o => o.key === 'near')
  const seekable = plan.others === 'unasked' || nearable
  const row = useRef<HTMLLIElement>(null)
  useEffect(() => {
    row.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [at])
  const color = fieldOf(atlas, (here ?? stops[0]).galaxy).color
  const title = <h1>{plan.from.title}<em>から</em>{plan.to.title}<em>まで</em></h1>
  if (plan.yet) {
    return (
      <Card color={color} label="航路">
        {title}
        {plan.yet === 'seeking' ? <p className="sub soon" role="status" data-wait>道を探しています</p>
          : <div className="acts"><button onClick={() => void openRoute(plan.from, plan.to)}>もう一度探す</button></div>}
      </Card>
    )
  }
  return (
    <Card color={color} label="航路">
      {title}
      <p className="sub">{end ? `リンクを ${stops.length - 1} 回たどって着きました` : `リンクを ${stops.length - 1} 回たどると着きます`}</p>
      <div className="acts">
        <button className="main" onClick={() => setPlaying(!playing)}>
          {at < 0 ? '出発する' : playing ? '止める' : end ? 'もう一度たどる' : '進む'}
        </button>
        {here && <button onClick={() => visitStop(-1)}>全体を見る</button>}
        {here && <button onClick={() => void openArticle(here)}>この記事で降りる</button>}
      </div>
      {!here && (plan.options.length > 1 || seekable) && (
        <>
          <h2>道を選ぶ</h2>
          <ol className="options">
            {plan.options.map((o, i) => (
              <li key={o.key}>
                <button
                  aria-pressed={i === pick}
                  onClick={() => i !== pick && pickOption(i)}
                  onPointerEnter={() => setPreview(i)}
                  onPointerLeave={() => setPreview(null)}
                  onFocus={() => setPreview(i)}
                  onBlur={() => setPreview(null)}
                >
                  <span className="t">{NAMES[o.key] ?? o.key}</span>
                  <span className="n">{o.stops.length - 1} 回</span>
                  <span className="s">{through(o)}</span>
                </button>
              </li>
            ))}
          </ol>
          {plan.others === 'seeking' && <p className="sub" role="status">別の道を探しています</p>}
          {seekable && plan.others !== 'seeking' && (
            <div className="acts">
              {plan.others === 'unasked' && <button onClick={() => void seekOthers()}>別の道を探す</button>}
              {nearable && <button onClick={() => void seekNear()}>話題をつたう道を探す</button>}
            </div>
          )}
        </>
      )}
      <h2>道のり</h2>
      <ol className="stops">
        {stops.map((s, i) => (
          <li key={s.id} ref={i === at ? row : undefined}
              className={i === at ? 'here' : i < at ? 'past' : ''} style={tone(fieldOf(atlas, s.galaxy).color)}>
            {i > 0 && <Leg key={stops[i - 1].id} from={stops[i - 1]} to={s} soon={at >= 0 && (i === at || i === at + 1)} />}
            <button onClick={() => visitStop(i)} aria-current={i === at ? 'step' : undefined}>
              <i /><span className="t">{s.title}</span>
              <span className="s">{atlas.galaxies[s.galaxy].label}</span>
            </button>
          </li>
        ))}
      </ol>
      {here ? <Lead key={here.id} title={here.title} />
        : <p className="count">引用: ウィキペディア日本語版(<a href={LICENSE_URL} target="_blank" rel="noreferrer">CC BY-SA 4.0</a>)</p>}
    </Card>
  )
}

/** 旅の途中、宇宙の下に出す字幕。 */
export function Caption() {
  const scene = useStore(s => s.scene)
  if (scene.kind !== 'route' || scene.at < 1) return null
  const stops = stopsOf(scene)
  return <CaptionText key={scene.at} from={stops[scene.at - 1]} to={stops[scene.at]} />
}

function CaptionText({ from, to }: { from: Stop; to: Stop }) {
  const f = useReason(from.title, to.title)
  if (f.state !== 'ok') return null
  return (
    <div className="caption">
      <small>「{from.title}」の本文より</small>
      <Quote r={f.reason} />
    </div>
  )
}
