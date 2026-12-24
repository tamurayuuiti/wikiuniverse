// src/state/voyage.ts
// 旅の操作: 記事を開く・銀河へ行く・航路を引く・戻る。
//
// 責務:
// - 利用者の操作 → API の問い合わせ → 画面の状態(store)と URL の更新
//
// 注意:
// - 応答は前後しうる。最後の操作だけを反映するため、番号札(ticket)で照合する。
// - URL には星番号ではなくタイトルを使う(星番号は出版のたびに変わりうる)。

import type { Article, Brief, Route } from '@/data/api'
import { api } from '@/data/api'
import { useStore } from './store'
import type { State } from './store'

const TRAIL_MAX = 30
let ticket = 0
let noticeTimer = 0

const set = (s: Partial<State>): void => useStore.setState(s)

export function say(text: string): void {
  window.clearTimeout(noticeTimer)
  set({ notice: text })
  noticeTimer = window.setTimeout(() => set({ notice: null }), 5000)
}

function writeUrl(hash: string): void {
  const next = hash ? `#${hash}` : location.pathname
  if (location.hash.slice(1) !== hash) history.pushState(null, '', next)
}

async function attempt<T>(work: Promise<T>, done: (v: T) => void): Promise<void> {
  const mine = ++ticket
  set({ busy: true })
  try {
    const v = await work
    if (mine === ticket) done(v)
  } catch (e) {
    if (mine === ticket) say(e instanceof Error ? e.message : String(e))
  } finally {
    if (mine === ticket) set({ busy: false })
  }
}

function showArticle(article: Article, record: boolean): void {
  const { trail } = useStore.getState()
  const here: Brief = { id: article.id, title: article.title, galaxy: article.galaxy }
  const rest = trail.filter(t => t.id !== here.id)
  set({
    scene: { kind: 'article', article },
    trail: [...rest, here].slice(-TRAIL_MAX),
    started: true,
    hover: null,
    playing: false,
  })
  if (record) writeUrl(`a=${encodeURIComponent(article.title)}`)
}

export function openArticle(id: number): Promise<void> {
  return attempt(api.article(id), a => showArticle(a, true))
}

export function openGalaxy(gal: number): void {
  ticket++
  set({ scene: { kind: 'galaxy', gal }, started: true, hover: null, playing: false, busy: false })
  writeUrl('')
}

export function goHome(record = true): void {
  ticket++
  set({ scene: { kind: 'universe' }, hover: null, playing: false, busy: false })
  if (record) writeUrl('')
}

/** 記事の選択を外す。視点と、預かっている出発地はそのまま残す(次の星を選べるように)。 */
export function deselect(): void {
  ticket++
  set({ scene: { kind: 'universe', stay: true }, hover: null, playing: false, busy: false })
  writeUrl('')
}

/** 一段引く: 記事・航路 → 銀河 → 宇宙。 */
export function stepBack(): void {
  const { scene, origin } = useStore.getState()
  if (origin) set({ origin: null })
  else if (scene.kind === 'article') openGalaxy(scene.article.galaxy)
  else if (scene.kind === 'route') void openArticle(scene.route.stops[scene.at].id)
  else goHome()
}

export function setOrigin(b: Brief | null): void {
  set({ origin: b })
}

/** 記事が選ばれた: 出発地を預かっていれば航路を引き、なければ開く。 */
export function choose(id: number): Promise<void> {
  const { origin } = useStore.getState()
  return origin ? openRoute(origin.id, id, false) : openArticle(id)
}

function showRoute(route: Route, scenic: boolean, record: boolean): void {
  const { stops } = route
  set({
    scene: { kind: 'route', route: { ...route, scenic }, at: 0 },
    origin: null,
    started: true,
    hover: null,
    playing: stops.length > 1,
  })
  if (record) {
    const q = new URLSearchParams({ from: stops[0].title, to: stops[stops.length - 1].title })
    if (scenic) q.set('scenic', '1')
    writeUrl(q.toString())
  }
}

export function openRoute(from: number, to: number, scenic: boolean): Promise<void> {
  if (from === to) {
    say('出発地と目的地が同じです')
    return Promise.resolve()
  }
  return attempt(api.route(from, to, scenic), r => showRoute(r, scenic, true))
}

export function visitStop(at: number, playing = false): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route' || at < 0 || at >= scene.route.stops.length) return
  set({ scene: { ...scene, at }, playing })
}

export function setPlaying(playing: boolean): void {
  const { scene } = useStore.getState()
  // 終点で再生を押したら、最初から旅をやり直す。
  if (playing && scene.kind === 'route' && scene.at === scene.route.stops.length - 1) {
    visitStop(0, true)
  } else set({ playing })
}

export function toggleField(i: number): void {
  const next = new Set(useStore.getState().fields)
  if (!next.delete(i)) next.add(i)
  set({ fields: next })
}

export function clearFields(): void {
  set({ fields: new Set() })
}

export function toggleBare(): void {
  // 出発地を預かったまま隠すと、星を押したときに理由の見えない航路が引かれる。
  set({ bare: !useStore.getState().bare, origin: null })
}

export function surprise(): Promise<void> {
  return attempt(api.picks(1).then(([one]) => api.article(one.id)), a => showArticle(a, true))
}

/** URL の内容を画面へ反映する(起動時と、ブラウザの戻る・進む)。 */
export function followUrl(): Promise<void> {
  const q = new URLSearchParams(location.hash.slice(1))
  const from = q.get('from')
  const to = q.get('to')
  const a = q.get('a')
  if (from && to) {
    const scenic = q.get('scenic') === '1'
    const work = Promise.all([api.lookup(from), api.lookup(to)]).then(([f, t]) => api.route(f.id, t.id, scenic))
    return attempt(work, r => showRoute(r, scenic, false))
  }
  if (a) return attempt(api.lookup(a).then(b => api.article(b.id)), x => showArticle(x, false))
  goHome(false)
  return Promise.resolve()
}
