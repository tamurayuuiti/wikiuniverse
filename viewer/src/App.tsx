// src/App.tsx
// ルート: データの読み込み → 描画エンジンの起動 → 画面の道具の配置。

import { useEffect, useRef } from 'react'
import { loadAtlas } from '@/data/atlas'
import { loadSite } from '@/data/site/client'
import { Engine } from '@/space/engine'
import { useStore } from '@/state/store'
import { followUrl, toggleBare } from '@/state/voyage'
import { Entry, Welcome } from '@/ui/Entry'
import { Dock, Legend, Tip } from '@/ui/Hud'
import { Panel } from '@/ui/Panel'
import { rehearse } from '@/ui/rehearse'
import { Caption } from '@/ui/Route'

const load = import.meta.env.MODE === 'site' ? loadSite : loadAtlas

export default function App() {
  const space = useRef<HTMLDivElement>(null)
  const atlas = useStore(s => s.atlas)
  const fatal = useStore(s => s.fatal)
  const progress = useStore(s => s.progress)
  const started = useStore(s => s.started)
  const bare = useStore(s => s.bare)
  const busy = useStore(s => s.busy)
  const notice = useStore(s => s.notice)

  useEffect(() => {
    let engine: Engine | null = null
    let live = true
    const onUrl = (): void => void followUrl()
    load(progress => useStore.setState({ progress }))
      .then(a => {
        if (!live || !space.current) return
        engine = new Engine(space.current, a)
        if (import.meta.env.DEV) Object.assign(window, { engine }) // 開発時の確認用
        useStore.setState({ atlas: a })
        window.addEventListener('popstate', onUrl)
        if (location.hash.length > 1) onUrl()
        else rehearse(() => useStore.getState().started)
      })
      .catch((e: unknown) => {
        if (live) useStore.setState({ fatal: e instanceof Error ? e.message : String(e) })
      })
    return () => {
      live = false
      window.removeEventListener('popstate', onUrl)
      engine?.dispose()
    }
  }, [])

  return (
    <div className={`app${started ? '' : ' intro'}${bare ? ' bare' : ''}`}>
      <div className="space" ref={space} />
      {atlas && !bare && (
        <>
          {started ? <Entry atlas={atlas} /> : <Welcome atlas={atlas} />}
          <Legend atlas={atlas} />
          <Panel />
          <Dock atlas={atlas} />
          <Caption />
          <Tip atlas={atlas} />
        </>
      )}
      {bare && <button className="unbare" onClick={toggleBare}>表示を戻す</button>}
      {busy && <div className="busy" role="status" aria-label="読み込み中" />}
      {notice && <div className="notice" role="status">{notice}</div>}
      {!atlas && (
        <div className="boot">
          {fatal ? (
            <>
              <p role="alert">{fatal}</p>
              <button className="again" onClick={() => location.reload()}>もう一度読み込む</button>
            </>
          ) : (
            <>
              <p>星を並べています</p>
              <div className="bar"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
