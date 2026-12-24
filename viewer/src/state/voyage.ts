// src/state/voyage.ts
// 旅の操作: 記事を開く・銀河へ行く・航路を引く・戻る。
//
// 責務:
// - 利用者の操作 → API の問い合わせ → 画面の状態(store)と URL の更新
//
// 注意:
// - 応答は前後しうる。最後の操作だけを反映するため、番号札(ticket)で照合する。
// - URL には星番号ではなくタイトルを使う(星番号は出版のたびに変わりうる)。

import type { Article, Brief, Option, Plan } from '@/data/api'
import { api } from '@/data/api'
import { stopsOf, useStore } from './store'
import type { Mode, RouteScene, State } from './store'

const TRAIL_MAX = 30
/** URL が指していて、まだ見つかっていない道。 */
let wish: string | null = null
/** 進行中の、別の道さがし。 */
let quest: AbortController | null = null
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
  return attempt(api.article(id), a => {
    showArticle(a, true)
    set({ mode: 'map' })
  })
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

/** 記事や航路の選択を外す。視点はそのまま残す(次の星を選べるように)。 */
export function deselect(): void {
  ticket++
  set({ scene: { kind: 'universe', stay: true }, hover: null, playing: false, busy: false })
  writeUrl('')
}

/** 一段引く: 記事 → 銀河 → 宇宙 / 航路の途中 → 航路の全体 → 宇宙。 */
export function stepBack(): void {
  const { scene } = useStore.getState()
  if (scene.kind === 'article') openGalaxy(scene.article.galaxy)
  else if (scene.kind === 'route' && scene.at >= 0) visitStop(-1)
  else goHome()
}

// ---- 航路 -------------------------------------------------------------------

export function setMode(mode: Mode): void {
  const { scene, from, to } = useStore.getState()
  set({ mode })
  if (mode === 'map') {
    if (scene.kind === 'route') deselect()
  } else if (from && to) resumeRoute()
  else if (scene.kind === 'article' && !from && !to) setEnd('from', scene.article)
}

/** 航路の片端を決める。両端がそろったら航路を引く。 */
export function setEnd(end: 'from' | 'to', b: Brief | null): void {
  const brief = b && { id: b.id, title: b.title, galaxy: b.galaxy }
  set(end === 'from' ? { from: brief } : { to: brief })
  const { from, to, scene } = useStore.getState()
  if (from && to) void openRoute(from, to)
  else if (scene.kind === 'route') deselect() // 端が欠けた航路は見せておけない
}

/** この記事を出発地にして、行き先を尋ねる。 */
export function departFrom(b: Brief): void {
  set({ mode: 'route', to: null })
  setEnd('from', b)
}

/** この記事を目的地にする。出発地が決まっていなければ尋ねる。 */
export function headFor(b: Brief): void {
  const { from, to } = useStore.getState()
  // 前の航路の出発地が残っていても、引き継がない。
  set({ mode: 'route', from: to || from?.id === b.id ? null : from })
  setEnd('to', b)
}

export function swapEnds(): void {
  const { from, to } = useStore.getState()
  set({ from: to, to: from })
  if (from && to) void openRoute(to, from)
}

/** 星が選ばれた: 星図なら記事を開き、航路なら空いている端に入れる。 */
export async function choose(id: number): Promise<void> {
  const { mode, from, to } = useStore.getState()
  if (mode === 'map') return openArticle(id)
  return attempt(api.brief(id), b => {
    if (from && !to) setEnd('to', b)
    else if (to && !from) setEnd('from', b)
    else departFrom(b)
  })
}

/** 後から見つかった道を、見ている航路の一覧に加える。 */
function extend(options: Option[], others?: Plan['others']): void {
  const { last, scene } = useStore.getState()
  if (!last) return
  // 番号で選んでいる道をずらさないよう、必ず末尾に足す。
  const known = last.plan.options
  const fresh = options.filter(o => !known.some(k => k.key === o.key || sameWay(k, o)))
  const next = { ...last, plan: { ...last.plan, options: [...known, ...fresh], others: others ?? last.plan.others } }
  set(scene === last ? { scene: next, last: next } : { last: next })
  const at = next.plan.options.findIndex(o => o.key === wish)
  if (scene === last && last.at < 0 && at > 0) {
    wish = null
    pickOption(at)
  }
}

const sameWay = (a: Option, b: Option): boolean =>
  a.stops.length === b.stops.length && a.stops.every((s, i) => s.id === b.stops[i].id)

/** 別の道を探して、見つかるたびに一覧へ加える(静的サイト版だけ。読む量が多いので、頼まれてから探す)。 */
export async function seekOthers(): Promise<void> {
  const { last } = useStore.getState()
  if (!last || !api.others || last.plan.others !== 'unasked') return
  const { from, to, options } = last.plan
  const mine = quest = new AbortController()
  extend([], 'seeking')
  try {
    const all = await api.others(from.id, to.id, options[0].stops.map(s => s.id), o => extend(o), mine.signal)
    if (mine.signal.aborted) return
    extend(all, 'done')
    if (!all.length) say('別の道は見つかりませんでした')
  } catch (e) {
    if (mine.signal.aborted) return
    extend([], 'unasked') // 見つかった分は残し、もう一度頼めるようにする
    say(e instanceof Error ? e.message : String(e))
  }
}

/** 話題をつたう道を探して選ぶ(静的サイト版だけ。読む量が多いので、頼まれてから探す)。 */
export function seekNear(): Promise<void> {
  const { last } = useStore.getState()
  if (!last || !api.near) return Promise.resolve()
  const { from, to, options } = last.plan
  return attempt(api.near(from.id, to.id, options.map(o => o.stops.map(s => s.id))), near => {
    if (near) {
      extend([near])
      const { scene } = useStore.getState()
      // 探している間に同じ道が別の名前で加わっていれば、そちらを選ぶ。
      const at = scene.kind === 'route' ? scene.plan.options.findIndex(o => sameWay(o, near)) : -1
      if (at >= 0) pickOption(at)
    } else say('いまある道より、話題がなだらかにつながる道はありませんでした')
  })
}

function showRoute(found: Plan, pick: number, record: boolean): void {
  const plan: Plan = { ...found, others: api.others && 'unasked' }
  wish = null
  quest?.abort()
  showScene({ kind: 'route', plan, pick, at: -1 })
  if (record) writeUrl(routeHash(plan, pick))
}

function showScene(scene: RouteScene): void {
  const { from, to } = scene.plan
  set({ mode: 'route', scene, last: scene, from, to, started: true, hover: null, preview: null, playing: false })
}

function routeHash(plan: Plan, pick: number): string {
  const q = new URLSearchParams({ from: plan.from.title, to: plan.to.title })
  if (pick > 0) q.set('via', plan.options[pick].key)
  return q.toString()
}

export function openRoute(from: Brief, to: Brief): Promise<void> {
  if (from.id === to.id) {
    set({ to: null })
    say('出発地と目的地が同じです')
    return Promise.resolve()
  }
  return attempt(api.routes(from.id, to.id), options => showRoute({ from, to, options }, 0, true))
}

/** タイトルの組から航路を引く(最初の画面の提案)。 */
export function openPair(from: string, to: string): Promise<void> {
  return attempt(planOf(from, to), p => showRoute(p, 0, true))
}

async function planOf(a: string, b: string): Promise<Plan> {
  const [from, to] = await Promise.all([api.lookup(a), api.lookup(b)])
  return { from, to, options: await api.routes(from.id, to.id) }
}

/** いまの両端の航路へ戻る(見ていた駅から)。まだ引けていなければ引き直す。 */
export function resumeRoute(): void {
  const { last, from, to } = useStore.getState()
  if (!from || !to) return
  if (!last || last.plan.from.id !== from.id || last.plan.to.id !== to.id) {
    void openRoute(from, to)
    return
  }
  ticket++
  set({ busy: false })
  showScene(last)
  writeUrl(routeHash(last.plan, last.pick))
}

/** 別の道に乗り換える(出発前の眺めに戻る)。 */
export function pickOption(pick: number): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route') return
  showScene({ ...scene, pick, at: -1 })
  // 道の選び直しは履歴に積まない(「戻る」で航路の前へ戻れるように)。
  history.replaceState(null, '', `#${routeHash(scene.plan, pick)}`)
}

/** 駅へ行く(-1 は航路の全体)。 */
export function visitStop(at: number, playing = false): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route' || at < -1 || at >= stopsOf(scene).length) return
  const next = { ...scene, at }
  set({ scene: next, last: next, playing, preview: null, hover: null })
}

export function setPlaying(playing: boolean): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route') return
  // 出発前か終点で再生を押したら、最初から旅を始める。
  if (playing && (scene.at < 0 || scene.at === stopsOf(scene).length - 1)) visitStop(0, true)
  else set({ playing })
}

export function setPreview(preview: number | null): void {
  set({ preview })
}

// ---- そのほか ---------------------------------------------------------------

export function toggleField(i: number): void {
  const next = new Set(useStore.getState().fields)
  if (!next.delete(i)) next.add(i)
  set({ fields: next })
}

export function clearFields(): void {
  set({ fields: new Set() })
}

export function toggleBare(): void {
  const { bare, mode, scene } = useStore.getState()
  // 入力欄を隠したまま星を押しても、航路の端に入れたことが見えない。星図として扱う。
  set({ bare: !bare, mode: scene.kind === 'route' ? mode : 'map' })
}

/** 行き先をまかせる: 星図では記事へ、航路では 2 つの記事を選んで旅へ。 */
export function surprise(): Promise<void> {
  if (useStore.getState().mode === 'map') {
    return attempt(api.picks(1).then(([one]) => api.article(one.id)), a => showArticle(a, true))
  }
  const work = api.picks(2, true).then(async ([from, to]) => ({ from, to, options: await api.routes(from.id, to.id) }))
  return attempt(work, p => showRoute(p, 0, true))
}

/** URL の内容を画面へ反映する(起動時と、ブラウザの戻る・進む)。 */
export function followUrl(): Promise<void> {
  const q = new URLSearchParams(location.hash.slice(1))
  const from = q.get('from')
  const to = q.get('to')
  const a = q.get('a')
  if (from && to) {
    const via = q.get('via')
    // 寄り道から戻ったときは、頼んで見つけた道もそのまま見せる。
    const { last } = useStore.getState()
    if (last?.plan.from.title === from && last.plan.to.title === to) {
      const pick = via ? last.plan.options.findIndex(o => o.key === via) : 0
      if (pick >= 0) {
        ticket++
        set({ busy: false })
        showScene({ ...last, pick, at: -1 })
        return Promise.resolve()
      }
    }
    return attempt(planOf(from, to), p => {
      const at = p.options.findIndex(o => o.key === via)
      showRoute(p, Math.max(0, at), false)
      if (at >= 0 || !via) return
      if (via === 'near' && api.near) void seekNear()
      else {
        wish = via
        void seekOthers()
      }
    })
  }
  if (a) {
    return attempt(api.lookup(a).then(b => api.article(b.id)), x => {
      showArticle(x, false)
      set({ mode: 'map' })
    })
  }
  goHome(false)
  return Promise.resolve()
}
