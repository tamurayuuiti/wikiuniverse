// src/ui/Panel.tsx
// 右側の案内: いま見ている記事・銀河・航路の説明。

import type { CSSProperties } from 'react'
import type { Related } from '@/data/api'
import type { Atlas } from '@/data/atlas'
import { fieldOf } from '@/data/atlas'
import { useStore } from '@/state/store'
import type { ArticleScene } from '@/state/store'
import { choose, departFrom, goHome, headFor, openArticle, openGalaxy } from '@/state/voyage'
import { Card, Lead } from './Card'
import { RouteCard } from './Route'

const num = (n: number): string => n.toLocaleString('ja-JP')
const tone = (color: string): CSSProperties => ({ '--c': color }) as CSSProperties

export function Panel() {
  const atlas = useStore(s => s.atlas)
  const scene = useStore(s => s.scene)
  if (!atlas || scene.kind === 'universe') return null
  if (scene.kind === 'article') {
    return <ArticleCard key={scene.article.id} atlas={atlas} scene={scene} />
  }
  if (scene.kind === 'galaxy') return <GalaxyCard key={scene.gal} atlas={atlas} gal={scene.gal} />
  return <RouteCard atlas={atlas} scene={scene} />
}

function why(r: Related): string {
  const link = { both: '互いに言及', out: 'この記事から言及', in: 'この記事へ言及', none: '' }[r.link]
  const shared = r.shared.length ? `共通: ${r.shared.join('、')}` : ''
  return [link, shared].filter(Boolean).join(' ・ ')
}

function ArticleCard({ atlas, scene }: { atlas: Atlas; scene: ArticleScene }) {
  const { article: a, detail, lost } = scene
  const hot = useStore(s => (s.hover?.kind === 'node' ? s.hover.index : -1))
  const f = fieldOf(atlas, a.galaxy)
  const point = (index: number | null): void =>
    useStore.setState({ hover: index === null ? null : { kind: 'node', index, x: -1, y: -1 } })
  return (
    <Card color={f.color} label="記事">
      <button className="crumb" onClick={() => openGalaxy(a.galaxy)} title="この銀河を見る">
        <i />{f.name}<span>›</span>{atlas.galaxies[a.galaxy].label}
      </button>
      <h1>{a.title || '…'}</h1>
      {a.title && <Lead title={a.title} />}
      <div className="acts">
        <button className="main" disabled={!a.title} onClick={() => departFrom(a)}>
          ここから航路を引く
        </button>
        <button disabled={!a.title} onClick={() => headFor(a)}>ここを目的地にする</button>
      </div>
      <h2>近い星</h2>
      {!detail && (lost
        ? <div className="acts"><button onClick={() => void openArticle(a)}>もう一度読み込む</button></div>
        : <p className="none soon" data-wait>近い星を読んでいます</p>)}
      {detail && <ol className="kin">
        {detail.related.map((r, i) => (
          <li key={r.id}>
            <button
              className={i === hot ? 'hot' : ''}
              style={tone(fieldOf(atlas, r.galaxy).color)}
              onClick={() => void choose(r)}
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
        {detail.related.length === 0 && <li className="none">つながりの見つからない、孤独な星です。</li>}
      </ol>}
      {detail && <p className="count">
        この記事が触れている記事 {num(detail.out)} ・ この記事に触れている記事 {num(detail.in)}
      </p>}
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
            <button style={tone(f.color)} onClick={() => void choose({ id, title, galaxy: gal })}>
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
