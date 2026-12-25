// src/state/voyage.ts
// 旅の操作: 記事を開く・銀河へ行く・航路を引く・戻る。
//
// 責務:
// - 利用者の操作 → API の問い合わせ → 画面の状態(store)と URL の更新
//
// 注意:
// - 行き先(星番号)が分かった時点で飛び立ち、中身は届いたら足す。別の場面へ移ったら、
//   前の行き先の読み込みは打ち切る(voyage)。
// - 応答は前後しうる。行き先を決める問い合わせは、最後の操作だけを番号札(ticket)で照合する。
// - URL には星番号ではなくタイトルを使う(星番号は出版のたびに変わりうる)。

import type { Article, Brief, Option, Plan, Stop } from '@/data/api'
import { api } from '@/data/api'
import { galaxyOf } from '@/data/atlas'
import { thrifty } from '@/data/site/client'
import { fetchSummary, glance } from '@/data/wiki'
import { stopsOf, useStore } from './store'
import type { ArticleScene, Mode, RouteScene, State } from './store'

const TRAIL_MAX = 30
/** 中身を覚えておく記事の数(戻る・進む・足あとで、すぐに見せる)。 */
const DETAILS = 30
/** URL が指していて、まだ見つかっていない道。 */
let wish: string | null = null
/** 進行中の、別の道さがし。 */
let quest: AbortController | null = null
let ticket = 0
/** いまの行き先の中身を読む係(場面が変わったら打ち切る)。 */
let voyage = new AbortController()
let noticeTimer = 0
/** これまでに出会った記事(題名 → 記事)。URL の題名を、問い合わせずに解決する。 */
const met = new Map<string, Brief>()
const details = new Map<number, Promise<Article>>()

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

/** 場面を移る: 前の行き先の読み込みと、答えを待っている問い合わせをやめる。 */
function depart(): AbortSignal {
  ticket++
  voyage.abort()
  voyage = new AbortController()
  return voyage.signal
}

const tell = (e: unknown): void => say(e instanceof Error ? e.message : String(e))

/** 行き先を決めるための問い合わせ(答えが届くまで場面は変えない)。 */
async function attempt<T>(work: Promise<T>, done: (v: T) => void): Promise<void> {
  const mine = ++ticket
  set({ busy: true })
  try {
    const v = await work
    if (mine === ticket) done(v)
  } catch (e) {
    if (mine === ticket) tell(e)
  } finally {
    if (mine === ticket) set({ busy: false })
  }
}

/** 記事の中身。一度読んだものは覚えておく。 */
function detailOf(id: number, signal?: AbortSignal): Promise<Article> {
  const old = details.get(id)
  if (old) return old
  const work = api.article(id, signal)
  details.set(id, work)
  let done = false
  const drop = (): void => {
    if (!done && details.get(id) === work) details.delete(id)
  }
  work.then(() => (done = true), drop)
  signal?.addEventListener('abort', drop, { once: true })
  if (details.size > DETAILS) details.delete(details.keys().next().value as number)
  return work
}

/** 記事へ飛び立ち、中身が届いたら足す(待っていることは、案内の中の置き場所が示す)。 */
async function visit(to: Brief, record: boolean): Promise<void> {
  const signal = depart()
  const here: Brief = { id: to.id, title: to.title, galaxy: to.galaxy }
  /** この行き先をまだ見せているなら、書き換える。 */
  const update = (s: Partial<ArticleScene>): void => {
    const { scene } = useStore.getState()
    if (!signal.aborted && scene.kind === 'article') set({ scene: { ...scene, ...s } })
  }
  /** 題名が分かったら、足あとと URL に残す。 */
  const sign = (b: Brief): void => {
    met.set(b.title, b)
    const rest = useStore.getState().trail.filter(t => t.id !== b.id)
    set({ trail: [...rest, b].slice(-TRAIL_MAX) })
    if (record) writeUrl(`a=${encodeURIComponent(b.title)}`)
  }
  set({ mode: 'map', scene: { kind: 'article', article: here, detail: null }, started: true, hover: null, playing: false, busy: false })
  if (here.title) sign(here)
  else {
    api.brief(here.id).then(b => {
      if (signal.aborted) return
      sign(b)
      update({ article: b })
    }, () => undefined) // 中身の側の失敗として伝わる
  }
  try {
    const detail = await detailOf(here.id, signal)
    update({ detail })
  } catch (e) {
    if (!signal.aborted) tell(e)
    update({ lost: true })
  }
}

/** 記事を開く(題名を知らなければ、星番号だけでよい)。 */
export function openArticle(to: Brief | number): Promise<void> {
  const { atlas } = useStore.getState()
  if (typeof to !== 'number') return visit(to, true)
  return visit({ id: to, title: '', galaxy: atlas ? galaxyOf(atlas.galaxies, to) : 0 }, true)
}

export function openGalaxy(gal: number): void {
  depart()
  set({ scene: { kind: 'galaxy', gal }, started: true, hover: null, playing: false, busy: false })
  writeUrl('')
}

export function goHome(record = true): void {
  depart()
  set({ scene: { kind: 'universe' }, hover: null, playing: false, busy: false })
  if (record) writeUrl('')
}

/** 記事や航路の選択を外す。視点はそのまま残す(次の星を選べるように)。 */
export function deselect(): void {
  depart()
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
  else if (scene.kind === 'article' && scene.article.title && !from && !to) setEnd('from', scene.article)
}

/** 航路の片端を決める。両端がそろったら航路を引く。 */
export function setEnd(end: 'from' | 'to', b: Brief | null): void {
  const brief = b && { id: b.id, title: b.title, galaxy: b.galaxy }
  set(end === 'from' ? { from: brief } : { to: brief })
  const { from, to, scene } = useStore.getState()
  if (from && to) {
    void openRoute(from, to)
    return
  }
  if (from) api.prepare?.(from.id) // 行き先を選んでいる間に読んでおく
  if (scene.kind === 'route') deselect() // 端が欠けた航路は見せておけない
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
export async function choose(star: Brief | number): Promise<void> {
  const { mode, from, to } = useStore.getState()
  if (mode === 'map') return openArticle(star)
  const put = (b: Brief): void => {
    if (from && !to) setEnd('to', b)
    else if (to && !from) setEnd('from', b)
    else departFrom(b)
  }
  if (typeof star === 'number') return attempt(api.brief(star), put)
  put(star)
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

/**
 * 両端を見せて飛び立ち、道が分かったら足す。
 * found = 分かった道のうち、最初に選ぶもの(省略すれば最短)。
 */
async function showRoute(ends: { from: Brief; to: Brief }, record: boolean, found?: (options: Option[]) => number): Promise<void> {
  const signal = depart()
  const from: Brief = { id: ends.from.id, title: ends.from.title, galaxy: ends.from.galaxy }
  const to: Brief = { id: ends.to.id, title: ends.to.title, galaxy: ends.to.galaxy }
  const stop = (b: Brief): Stop => ({ ...b, out: 0, links: [] })
  const plan: Plan = { from, to, options: [{ key: 'short', stops: [stop(from), stop(to)] }], yet: 'seeking' }
  met.set(from.title, from).set(to.title, to)
  wish = null
  quest?.abort()
  showScene({ kind: 'route', plan, pick: 0, at: -1 })
  set({ busy: true })
  if (record) writeUrl(routeHash(plan, 0))
  try {
    const options = await solve(from.id, to.id, signal, ([o]) => {
      if (signal.aborted) return
      const stops = o.stops.map(x => ({ ...x, title: x.id === from.id ? from.title : x.id === to.id ? to.title : '' }))
      showScene({ kind: 'route', plan: { from, to, options: [{ ...o, stops }], others: api.others && 'unasked', unnamed: true }, pick: 0, at: -1 })
    })
    if (signal.aborted) return
    showScene({ kind: 'route', plan: { from, to, options, others: api.others && 'unasked' }, pick: found?.(options) ?? 0, at: -1 })
  } catch (e) {
    if (signal.aborted) return
    tell(e)
    showScene({ kind: 'route', plan: { ...plan, yet: 'lost' }, pick: 0, at: -1 })
  } finally {
    if (!signal.aborted) set({ busy: false })
  }
}

interface Aimed {
  key: string
  work: Promise<Option[]>
  stop: AbortController
  /** 決まっているが、駅の題名を待っている道。 */
  bare?: Option[]
  /** bare を受け取る係。 */
  early?: (o: Option[]) => void
}
/** 入力欄で選ばれている候補への、先に解き始めた航路(1 つだけ)。 */
let aimed: Aimed | null = null

/** 両端の間の道。先に解き始めてあれば、その答えを待つ。early には、題名の無い道を先に渡す。 */
function solve(a: number, b: number, signal: AbortSignal, early: (o: Option[]) => void): Promise<Option[]> {
  const ready = aimed
  aimed = null
  if (ready?.key !== `${a}-${b}`) {
    ready?.stop.abort()
    return api.routes(a, b, signal, early)
  }
  signal.addEventListener('abort', () => ready.stop.abort(), { once: true })
  ready.early = early
  if (ready.bare) early(ready.bare)
  return ready.work
}

/** 航路の端の候補が選ばれている: もう片端が決まっていれば道を解き始め、出発地だけなら要るものを読む。 */
function aimRoute(from: Brief | null, to: Brief | null): void {
  if (!api.prepare || thrifty() || !from || from.id === to?.id) return
  if (!to) return api.prepare(from.id)
  const key = `${from.id}-${to.id}`
  if (aimed?.key === key) return
  aimed?.stop.abort()
  const stop = new AbortController()
  const work = api.routes(from.id, to.id, stop.signal, o => {
    mine.bare = o
    mine.early?.(o)
  })
  const mine: Aimed = aimed = { key, work, stop }
  work.then(() => (mine.bare = undefined), () => {
    if (aimed === mine) aimed = null
  })
}

export const aimFrom = (b: Brief): void => aimRoute(b, useStore.getState().to)
export const aimTo = (b: Brief): void => aimRoute(useStore.getState().from, b)

/** 検索の候補が選ばれている: 中身と冒頭文を先に読む(画像は、開いてから)。 */
export function aimArticle(b: Brief): void {
  if (!api.prepare || thrifty()) return
  detailOf(b.id).catch(() => undefined)
  void fetchSummary(b.title)
}

/** 解いてある航路を見せる。 */
function showTrip(options: Option[]): void {
  depart()
  const brief = ({ id, title, galaxy }: Stop): Brief => ({ id, title, galaxy })
  const [from, to] = [options[0].stops[0], options[0].stops[options[0].stops.length - 1]].map(brief)
  const plan: Plan = { from, to, options, full: true }
  met.set(from.title, from).set(to.title, to)
  wish = null
  quest?.abort()
  showScene({ kind: 'route', plan, pick: 0, at: -1 })
  set({ busy: false }) // 場面を移ると、この問い合わせ(attempt)の側では消されない
  writeUrl(routeHash(plan, 0))
}

/** まだ旅に出られない航路か。 */
const unfit = (plan: Plan): boolean => plan.yet !== undefined || plan.unnamed === true

function showScene(scene: RouteScene): void {
  const { from, to } = scene.plan
  set({ mode: 'route', scene, from, to, started: true, hover: null, preview: null, playing: false })
  if (!unfit(scene.plan)) set({ last: scene }) // 引けていない航路へは戻れない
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
  return showRoute({ from, to }, true)
}

/** タイトルの組から航路を引く(最初の画面の提案)。 */
export function openPair(from: string, to: string): Promise<void> {
  return reach([from, to], ([a, b]) => showRoute({ from: a, to: b }, true))
}

/** 押されそうな題名を、先に記事に直しておく(静的サイト版だけ)。 */
export function foresee(titles: string[]): void {
  if (!api.prepare || thrifty()) return
  for (const t of titles) if (!met.has(t)) api.lookup(t).then(b => met.set(t, b), () => undefined)
}

/** 題名を記事に直してから進む。すべて知っている題名なら、その場で進む。 */
async function reach(titles: string[], go: (b: Brief[]) => Promise<void>): Promise<void> {
  const known = titles.map(t => met.get(t))
  if (known.every(b => b !== undefined)) return go(known)
  let next: Promise<void> | undefined
  await attempt(Promise.all(titles.map((t, i) => known[i] ?? api.lookup(t))), b => {
    next = go(b)
  })
  return next
}

/** いまの両端の航路へ戻る(見ていた駅から)。まだ引けていなければ引き直す。 */
export function resumeRoute(): void {
  const { last, from, to } = useStore.getState()
  if (!from || !to) return
  if (!last || last.plan.from.id !== from.id || last.plan.to.id !== to.id) {
    void openRoute(from, to)
    return
  }
  depart()
  set({ busy: false })
  showScene(last)
  writeUrl(routeHash(last.plan, last.pick))
}

/** 別の道に乗り換える(出発前の眺めに戻る)。 */
export function pickOption(pick: number): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route' || unfit(scene.plan)) return
  showScene({ ...scene, pick, at: -1 })
  // 道の選び直しは履歴に積まない(「戻る」で航路の前へ戻れるように)。
  history.replaceState(null, '', `#${routeHash(scene.plan, pick)}`)
}

/** 駅へ行く(-1 は航路の全体)。 */
export function visitStop(at: number, playing = false): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route' || unfit(scene.plan) || at < -1 || at >= stopsOf(scene).length) return
  const next = { ...scene, at }
  set({ scene: next, last: next, playing, preview: null, hover: null })
  if (at >= 0) void dress(next)
}

/** 駅から出ているリンク(眺めの飾り)がまだ無ければ、読んで足す。 */
async function dress({ plan, pick }: RouteScene): Promise<void> {
  const { key, stops } = plan.options[pick]
  if (!api.stops || stops.every(s => s.links)) return
  const full = await api.stops(stops.map(s => s.id)).catch(() => null) // 飾りなので、読めなくても旅は続く
  const { last, scene } = useStore.getState()
  if (!full || last?.plan.from.id !== plan.from.id || last.plan.to.id !== plan.to.id) return
  const options = last.plan.options.map(o => (o.key === key ? { key, stops: full.map((s, i) => ({ ...s, quote: stops[i].quote })) } : o))
  const next = { ...last, plan: { ...last.plan, options } }
  set(scene === last ? { scene: next, last: next } : { last: next })
}

export function setPlaying(playing: boolean): void {
  const { scene } = useStore.getState()
  if (scene.kind !== 'route' || unfit(scene.plan)) return
  // 出発前か終点で再生を押したら、最初から旅を始める。
  if (playing && (scene.at < 0 || scene.at === stopsOf(scene).length - 1)) visitStop(0, true)
  else set({ playing })
}

export function setPreview(preview: number | null): void {
  set({ preview })
}

// ---- そのほか ---------------------------------------------------------------

/** 先に選んで中身を読み始めてある、次の「どこかへ」の行き先。 */
let spare: Promise<Brief> | null = null
/** 次の「おまかせの航路」。 */
let spareTrip: Promise<Option[]> | null = null

/** 次の「どこかへ」の行き先を 1 つだけ用意しておく。旅が始まるまでは、Wikipedia へは頼まない。 */
export function stock(): void {
  if (!api.prepare || thrifty() || spare) return
  spare = api.picks(1).then(([one]) => {
    detailOf(one.id).catch(() => undefined)
    if (useStore.getState().started) void glance(one.title)
    return one
  })
  spare.catch(() => {
    spare = null
  })
}

/** 次の「おまかせの航路」を 1 つだけ選び、星の席順と最初の駅の冒頭文を用意しておく。 */
function stockTrip(): void {
  if (!api.trip || thrifty() || spareTrip) return
  spareTrip = api.trip().then(options => {
    useStore.getState().atlas?.seat?.(options.flatMap(o => o.stops.map(s => s.galaxy)), true)
    void fetchSummary(options[0].stops[0].title)
    return options
  })
  spareTrip.catch(() => {
    spareTrip = null
  })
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
  const { bare, mode, scene } = useStore.getState()
  // 入力欄を隠したまま星を押しても、航路の端に入れたことが見えない。星図として扱う。
  set({ bare: !bare, mode: scene.kind === 'route' ? mode : 'map' })
}

/** 行き先をまかせる: 星図では記事へ、航路では 2 つの記事を選んで旅へ。 */
export async function surprise(): Promise<void> {
  let next: Promise<void> | undefined
  if (useStore.getState().mode === 'route') {
    if (api.trip) {
      const ready = spareTrip
      spareTrip = null
      await attempt(ready ?? api.trip(), showTrip)
      return stockTrip()
    }
    await attempt(api.picks(2, true), ([from, to]) => {
      next = showRoute({ from, to }, true)
    })
    return next
  }
  const ready = spare
  spare = null
  await attempt(ready ?? api.picks(1).then(([one]) => one), one => {
    next = visit(one, true)
  })
  await next
  stock() // 続けて押されることが多い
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
        depart()
        set({ busy: false })
        showScene({ ...last, pick, at: -1 })
        return Promise.resolve()
      }
    }
    return reach([from, to], async ([x, y]) => {
      let at = 0
      await showRoute({ from: x, to: y }, false, options => {
        at = via ? options.findIndex(o => o.key === via) : 0
        return Math.max(0, at)
      })
      const { scene } = useStore.getState()
      if (at >= 0 || scene.kind !== 'route' || scene !== useStore.getState().last) return
      if (via === 'near' && api.near) void seekNear()
      else {
        wish = via
        void seekOthers()
      }
    })
  }
  if (a) return reach([a], ([b]) => visit(b, false))
  goHome(false)
  return Promise.resolve()
}
