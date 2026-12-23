// src/ui/Panel.tsx
// 右側の案内: いま見ている記事・銀河・航路の説明。

import { useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { Article, Related, Route } from '@/data/api'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import type { Summary } from '@/data/wiki'
import { fetchSummary, wikiUrl } from '@/data/wiki'
import { useStore } from '@/state/store'
import {
  choose, goHome, openArticle, openGalaxy, openRoute, setOrigin, setPlaying, visitStop,
} from '@/state/voyage'

const num = (n: number): string => n.toLocaleString('ja-JP')
const tone = (color: string): CSSProperties => ({ '--c': color }) as CSSProperties

export function Panel() {
  const atlas = useStore(s => s.atlas)
  const scene = useStore(s => s.scene)
  if (!atlas || scene.kind === 'universe') return null
  if (scene.kind === 'article') {
    return <ArticleCard key={scene.article.id} atlas={atlas} a={scene.article} />
  }
  if (scene.kind === 'galaxy') return <GalaxyCard key={scene.gal} atlas={atlas} gal={scene.gal} />
  return <RouteCard atlas={atlas} route={scene.route} at={scene.at} />
}

function Card({ color, label, children }: { color: string; label: string; children: ReactNode }) {
  return (
    <aside className="panel" style={tone(color)} aria-label={label}>
      {children}
    </aside>
  )
}

/** Wikipedia から取った冒頭文(取れなければ何も出さない)。 */
function Lead({ title }: { title: string }) {
  const [s, setS] = useState<Summary | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void fetchSummary(title).then(v => live && setS(v))
    return () => {
      live = false
    }
  }, [title])
  if (s === undefined) return <div className="lead wait" aria-hidden="true" />
  if (s === null) return null
  return (
    <div className="lead">
      {s.image && <img src={s.image} alt="" />}
      <p>{s.extract}</p>
      <small>出典: ウィキペディア日本語版(CC BY-SA 4.0)</small>
    </div>
  )
}

function why(r: Related): string {
  const link = { both: '互いに言及', out: 'この記事から言及', in: 'この記事へ言及', none: '' }[r.link]
  const shared = r.shared.length ? `共通: ${r.shared.join('、')}` : ''
  return [link, shared].filter(Boolean).join(' ・ ')
}

function ArticleCard({ atlas, a }: { atlas: Atlas; a: Article }) {
  const hot = useStore(s => (s.hover?.kind === 'node' ? s.hover.index : -1))
  const f = fieldOf(atlas, a.galaxy)
  const point = (index: number | null): void =>
    useStore.setState({ hover: index === null ? null : { kind: 'node', index, x: -1, y: -1 } })
  return (
    <Card color={f.color} label="記事">
      <button className="crumb" onClick={() => openGalaxy(a.galaxy)} title="この銀河を見る">
        <i />{f.name}<span>›</span>{atlas.galaxies[a.galaxy].label}
      </button>
      <h1>{a.title}</h1>
      <Lead title={a.title} />
      <div className="acts">
        <button className="main" onClick={() => setOrigin({ id: a.id, title: a.title, galaxy: a.galaxy })}>
          ここから航路を引く
        </button>
        <a href={wikiUrl(a.title)} target="_blank" rel="noreferrer">記事を読む ↗</a>
      </div>
      <h2>近い星</h2>
      <ol className="kin">
        {a.related.map((r, i) => (
          <li key={r.id}>
            <button
              className={i === hot ? 'hot' : ''}
              style={tone(fieldOf(atlas, r.galaxy).color)}
              onClick={() => void choose(r.id)}
              onPointerEnter={() => point(i)}
              onPointerLeave={() => point(null)}
              onFocus={() => point(i)}
              onBlur={() => point(null)}
            >
              <i />
              <span className="t">{r.title}</span>
              <span className="s">{why(r)}</span>
            </button>
          </li>
        ))}
        {a.related.length === 0 && <li className="none">つながりの見つからない、孤独な星です。</li>}
      </ol>
      <p className="count">
        この記事が触れている記事 {num(a.out)} ・ この記事に触れている記事 {num(a.in)}
      </p>
    </Card>
  )
}

function GalaxyCard({ atlas, gal }: { atlas: Atlas; gal: number }) {
  const g = atlas.galaxies[gal]
  const f = fieldOf(atlas, gal)
  const macro = g.macro >= 0 ? atlas.macros[g.macro] : null
  return (
    <Card color={f.color} label="銀河">
      <button className="crumb" onClick={() => goHome()} title="宇宙全体へ戻る">
        <i />{f.name}{macro && <><span>›</span>{macro.label}</>}
      </button>
      <h1>{g.label}</h1>
      <p className="sub">{num(g.n)} の記事が集まる銀河</p>
      <h2>この銀河らしい記事</h2>
      <ol className="kin">
        {g.reps.map(([id, title]) => (
          <li key={id}>
            <button style={tone(f.color)} onClick={() => void choose(id)}>
              <i /><span className="t">{title}</span>
            </button>
          </li>
        ))}
      </ol>
      {g.near.length > 0 && (
        <>
          <h2>となりの銀河</h2>
          <div className="chips">
            {g.near.map(n => (
              <button key={n} style={tone(fieldOf(atlas, n).color)} onClick={() => openGalaxy(n)}>
                <i />{atlas.galaxies[n].label}
              </button>
            ))}
          </div>
        </>
      )}
      <p className="count">拡大すると、星の名前が見えてきます。星を押すとその記事へ。</p>
    </Card>
  )
}

function RouteCard({ atlas, route, at }: { atlas: Atlas; route: Route; at: number }) {
  const playing = useStore(s => s.playing)
  const { stops, scenic } = route
  const here = stops[at]
  const last = stops[stops.length - 1]
  const redraw = (v: boolean): void => {
    if (v !== scenic) void openRoute(stops[0].id, last.id, v)
  }
  return (
    <Card color={fieldOf(atlas, here.galaxy).color} label="航路">
      <div className="crumb still"><i />航路</div>
      <h1>{stops[0].title}<em>から</em>{last.title}<em>まで</em></h1>
      <p className="sub">リンクを {stops.length - 1} 回たどると着きます</p>
      <div className="seg" role="group" aria-label="道の選び方">
        <button aria-pressed={!scenic} onClick={() => redraw(false)}>最短</button>
        <button aria-pressed={scenic} onClick={() => redraw(true)} title="有名な記事を避けて進みます">寄り道</button>
      </div>
      <ol className="stops">
        {stops.map((s, i) => (
          <li key={s.id} className={i === at ? 'here' : i < at ? 'past' : ''}
              style={tone(fieldOf(atlas, s.galaxy).color)}>
            {i > 0 && <span className="leg">{s.mutual ? '互いに言及' : '本文で言及'}</span>}
            <button onClick={() => visitStop(i)} aria-current={i === at ? 'step' : undefined}>
              <i /><span className="t">{s.title}</span>
              <span className="s">{atlas.galaxies[s.galaxy].label}</span>
            </button>
          </li>
        ))}
      </ol>
      <div className="acts">
        <button className="main" onClick={() => setPlaying(!playing)}>
          {playing ? '止める' : at === stops.length - 1 ? 'もう一度たどる' : '進む'}
        </button>
        <button onClick={() => void openArticle(here.id)}>この記事で降りる</button>
      </div>
      <Lead key={here.id} title={here.title} />
    </Card>
  )
}
