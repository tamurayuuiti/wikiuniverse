// src/data/site/route.ts
// 航路の探索: 要るリンクだけを読みながら、wu/atlas/query.py と同じ良さの道を求める。
//
// 考え方:
// - 良い道 = 歩数が最小で、途中の記事の重み log2(4 + 被リンク数) の和が最小の道。
// - 両端から 1 段ずつ広げ、向かい合う 2 つの波面を結ぶリンクを、重みの小さい記事から
//   順に読んで探す。残りをどう組み合わせても今の道に勝てなくなったら読むのをやめる
//   (= 全部読んだのと同じ答えだと分かった時点で止まる)。
// - 手間のかかる記事が出発地なら、2 歩先の表(記事ごとに 1 つ)を先に読む。どの記事へ
//   最低いくらの重みで行けるかが分かるので、つながる所だけを確かめれば済む。
// - 話題をつたう道も両端から広げる。向かいの波の先端までに最低どれだけかかるかを見積もり、
//   見込みのある記事から少しずつ読む。今の道に勝てる記事が無くなったら、残りは読まない。
//
// 注意:
// - 記事数ぶんの配列は使い回す(1 件の探索を終えるまで、次の探索を始めない)。

import { HOP_FAR, HOP_NEAR, STEP } from './graph.ts'
import type { Graph, Links } from './graph.ts'

/** 通ってよい記事の条件。 */
export interface Rule {
  /** 交差点(年・一覧など)を避けるか。 */
  avoid: boolean
  banned?: ReadonlySet<number>
  /** 被リンク数の上限。 */
  cap?: number
  /** 出発地 → 目的地の直接のリンクを使わない。 */
  indirect?: boolean
  /** 歩数の上限。 */
  limit?: number
}

/** 2 歩で行ける記事と、途中の記事の重みの下限。 */
export interface Two {
  ids: number[]
  low: number[]
}

const NONE = 255
const MAX_STEPS = 40
const BEAM = 4000
const NEAR_DEPTH = 3
/** 波面を結ぶリンクを探すとき、最初に読む手間(単位は shelf.ts の Blocks.tally。回を追うごとに倍にする)。 */
const BATCH = 600
/** 話題をつたう道で、最初に読む手間と、回を追うごとに増やす倍率(往復を増やさないよう、大きく増やす)。 */
const NEAR_BATCH = 800
const NEAR_GROW = 4
const FAR = 60 // 話題をつたう道の、費用の最初の上限

/** 片側から広げた波。 */
class Wave {
  readonly links: Links
  readonly cost: Float64Array
  readonly from: Int32Array
  readonly level: Uint8Array
  front: number[] = []
  depth = 0
  private touched: number[] = []

  constructor(links: Links, n: number) {
    this.links = links
    this.cost = new Float64Array(n)
    this.from = new Int32Array(n)
    this.level = new Uint8Array(n).fill(NONE)
  }

  reset(id: number): void {
    for (const v of this.touched) this.level[v] = NONE
    this.touched = [id]
    this.front = [id]
    this.depth = 0
    this.level[id] = 0
    this.cost[id] = 0
    this.from[id] = -1
  }

  /** 波面を 1 段進める。各記事へは、最も軽い道だけを残す。 */
  async advance(ok: (v: number) => boolean, weight: (v: number) => number): Promise<void> {
    const lists = await this.links.of(this.front)
    const { cost, from, level } = this
    const next: number[] = []
    const depth = this.depth + 1
    for (const u of this.front) {
      const c = cost[u]
      for (const v of lists(u)) {
        if (level[v] === NONE) {
          if (!ok(v)) continue
          level[v] = depth
          next.push(v)
        } else if (level[v] !== depth || c > cost[v] || (c === cost[v] && u > from[v])) continue
        cost[v] = c
        from[v] = u
      }
    }
    for (const v of next) {
      cost[v] += weight(v)
      this.touched.push(v)
    }
    this.front = next
    this.depth = depth
  }

  trace(id: number): number[] {
    const path: number[] = []
    for (let v = id; v !== -1; v = this.from[v]) path.push(v)
    return path
  }
}

interface Bridge {
  /** 見つけた最良のリンク。無ければ、すべて読み終えた側だけが分かる。 */
  link: [number, number] | null
  spent: 'f' | 'b'
}

export class Router {
  /** 2 歩先の表(1 回で約 30 KB)を読むのは、読まない場合の手間がこれ以上のとき。 */
  worth = 100
  private readonly g: Graph
  private readonly f: Wave
  private readonly b: Wave
  private readonly two: (id: number) => Promise<Two | null>
  private last: Promise<unknown> = Promise.resolve()

  constructor(g: Graph, two: (id: number) => Promise<Two | null> = () => Promise.resolve(null)) {
    this.g = g
    this.two = two
    this.f = new Wave(g.out, g.n)
    this.b = new Wave(g.in, g.n)
  }

  private readonly weight = (v: number): number => Math.log2(4 + this.g.indeg[v])

  /** 途中の記事の重みの和。 */
  cost(path: number[]): number {
    return path.slice(1, -1).reduce((s, v) => s + this.weight(v), 0)
  }

  /** 最短の道。無ければ null。 */
  find(a: number, b: number, rule: Rule, live: () => void = () => {}): Promise<number[] | null> {
    const work = this.last.then(() => this.solve(a, b, rule, live))
    this.last = work.catch(() => undefined)
    return work
  }

  private async solve(a: number, b: number, rule: Rule, live: () => void): Promise<number[] | null> {
    const { g, f, b: r } = this
    const { avoid, banned, cap = Infinity, limit = MAX_STEPS } = rule
    const ok = (v: number): boolean => !(avoid && g.isCross(v)) && g.indeg[v] <= cap && !banned?.has(v)
    f.reset(a)
    r.reset(b)
    await Promise.all([g.out.of([a]), g.in.of([b])])
    while (f.depth + r.depth + 1 <= limit && f.front.length && r.front.length) {
      live()
      let spent: 'f' | 'b' = 'f'
      if (f.depth + r.depth > 0 || !rule.indirect) {
        const got = await this.shortcut(a, avoid, live) ?? await this.bridge(live)
        if (got.link) return [...f.trace(got.link[0]).reverse(), ...r.trace(got.link[1])]
        spent = got.spent
      }
      if (spent === 'f') await f.advance(v => v !== b && ok(v), this.weight)
      else await r.advance(v => v !== a && ok(v), this.weight)
    }
    return null
  }

  /**
   * bridge と同じ答えを、出発地 a の 2 歩先の表を使って出す。表が無いか、使うまでもなければ null。
   * 表の重みは下限なので、和の下限が小さい記事から順にリンク元を読み、今の道に勝てなくなったら止める。
   */
  private async shortcut(a: number, avoid: boolean, live: () => void): Promise<Bridge | null> {
    const { f, b: r, g } = this
    if (!avoid || f.depth !== 1) return null
    if (r.depth === 0 && r.front.some(v => g.isCross(v))) return null   // 表に交差点は載っていない
    const toll = (w: Wave): number => {
      const tally = w.links.tally()
      return w.front.reduce((_, v) => tally(v), 0)
    }
    const tollF = toll(f)
    const tollB = toll(r)
    if (Math.min(tollF, tollB) < this.worth) return null
    const two = await this.two(a)
    if (!two) return null
    const near: [v: number, low: number][] = []
    two.ids.forEach((v, i) => {
      if (r.level[v] === r.depth) near.push([v, two.low[i] + r.cost[v]])
    })
    near.sort((p, q) => p[1] - q[1] || p[0] - q[0])
    let best = Infinity
    let link: [number, number] | null = null
    for (let i = 0, size = 8; i < near.length && near[i][1] < best; size *= 2) {
      live()
      const some = near.slice(i, i += size).filter(p => p[1] < best).map(p => p[0])
      const inn = await g.in.of(some)
      for (const v of some) {
        for (const u of inn(v)) {
          if (f.level[u] === 1 && f.cost[u] + r.cost[v] < best) [best, link] = [f.cost[u] + r.cost[v], [u, v]]
        }
      }
    }
    // つながらなければ、次も表が使えるよう、なるべく目的地の側を広げる。
    return { link, spent: tollB <= 2 * tollF ? 'b' : 'f' }
  }

  /** 2 つの波面を結ぶ、重みの和が最小のリンク(それが最小だと確かめてから返す)。 */
  private async bridge(live: () => void): Promise<Bridge> {
    const F = this.sorted(this.f)
    const B = this.sorted(this.b)
    const lf = this.f.level
    const lb = this.b.level
    let x = 0
    let y = 0
    let best = Infinity
    let link: [number, number] | null = null
    let budget = BATCH
    for (;;) {
      if (x >= F.ids.length) return { link, spent: 'f' }
      if (y >= B.ids.length) return { link, spent: 'b' }
      if (F.cost[x] + B.cost[y] >= best) return { link, spent: 'f' }
      live()
      let nx = x
      let ny = y
      // 手間 most までで、区切り i, j へ近づけるだけ進む(少なくとも 1 件)。
      const go = (i: number, j: number, most: number): void => {
        const f = F.toll[i] - F.toll[x]
        const share = most * (f / Math.max(1, f + B.toll[j] - B.toll[y]))
        while (nx < i && F.toll[nx + 1] - F.toll[x] <= share) nx++
        while (ny < j && B.toll[ny + 1] - B.toll[y] <= most - share) ny++
        if (nx === x && ny === y) {
          if (i > x) nx++
          else ny++
        }
      }
      if (best < Infinity) {
        // 「これより先は、どの組も今の道に勝てない」と言えるまでに読む量が最小の区切りを選ぶ。
        let least = Infinity
        let [ex, ey] = [x, y]
        let j = B.ids.length
        for (let i = x; i <= F.ids.length; i++) {
          if (i === F.ids.length) j = y
          else while (j > y && F.cost[i] + B.cost[j - 1] >= best) j--
          const toll = F.toll[i] + B.toll[j]
          if (toll < least) [least, ex, ey] = [toll, i, j]
        }
        // 読むうちにもっと良い道が見つかれば、残りは読まずに済む。
        if (least - F.toll[x] - B.toll[y] <= budget * 1.5) [nx, ny] = [ex, ey]
        else go(ex, ey, budget)
      } else {
        const restF = F.toll[F.ids.length] - F.toll[x]
        const restB = B.toll[B.ids.length] - B.toll[y]
        if (Math.min(restF, restB) <= budget) {
          if (restF <= restB) nx = F.ids.length
          else ny = B.ids.length
        } else {
          while (nx < F.ids.length && (nx === x || F.toll[nx + 1] - F.toll[x] <= budget / 2)) nx++
          while (ny < B.ids.length && (ny === y || B.toll[ny + 1] - B.toll[y] <= budget / 2)) ny++
        }
      }
      budget *= 2
      const us = F.ids.slice(x, nx)
      const vs = B.ids.slice(y, ny)
      const [out, inn] = await Promise.all([this.g.out.of(us), this.g.in.of(vs)])
      for (const u of us) {
        const c = this.f.cost[u]
        for (const v of out(u)) {
          if (lb[v] === this.b.depth && c + this.b.cost[v] < best) [best, link] = [c + this.b.cost[v], [u, v]]
        }
      }
      for (const v of vs) {
        const c = this.b.cost[v]
        for (const u of inn(v)) {
          if (lf[u] === this.f.depth && c + this.f.cost[u] < best) [best, link] = [c + this.f.cost[u], [u, v]]
        }
      }
      x = nx
      y = ny
    }
  }

  /** 波面を軽い順に並べ、先頭 i 件を読む手間 toll[i] を添える。 */
  private sorted(w: Wave): { ids: number[]; cost: Float64Array; toll: Float64Array } {
    const ids = [...w.front].sort((p, q) => w.cost[p] - w.cost[q] || p - q)
    const toll = new Float64Array(ids.length + 1)
    const tally = w.links.tally()
    ids.forEach((v, i) => {
      toll[i + 1] = tally(v)
    })
    return { ids, cost: Float64Array.from(ids, v => w.cost[v]), toll }
  }

  // ---- 話題をつたう道 --------------------------------------------------------

  /** 道の「話題の飛び」の合計。 */
  leaps(path: number[]): number {
    let s = 0
    for (let i = 1; i < path.length; i++) s += this.g.step(path[i - 1], path[i])
    return s
  }

  /** 話題の飛びの合計が、known のどれよりも小さい道。無ければ null。avoid = 交差点を避けるか。 */
  async near(a: number, b: number, avoid: boolean, known: number[][], live: () => void = () => {}): Promise<number[] | null> {
    const { g } = this
    const ok = (v: number): boolean => !(avoid && g.isCross(v))
    let best = Math.min(FAR, ...known.filter(p => p.length > 2).map(p => this.leaps(p))) - 1e-9
    let path: number[] | null = null
    await Promise.all([g.out.of([a]), g.in.of([b])])
    const side = (links: Links, home: number, end: number, ahead: boolean): Side => ({
      links, home, end, ahead, levels: [{ id: [home], cost: [0], back: [-1] }], where: [new Map([[home, 0]])], left: [],
    })
    const sides = [side(g.out, a, b, true), side(g.in, b, a, false)]

    for (;;) {
      live()
      // 読む手間の少ない側を 1 段進める。
      const plans = sides.map((s, k) => {
        if (s.levels.length > NEAR_DEPTH) return null
        const L = s.levels[s.levels.length - 1]
        const rest = this.rest(sides[1 - k])
        const bound = L.id.map((v, i) => L.cost[i] + rest[g.galaxy[v]] + (s.ahead ? 0 : g.fame(v)))
        const hope = L.id.map((_, i) => i)
          .filter(i => L.id[i] !== s.end && bound[i] < best)
          .sort((i, j) => bound[i] - bound[j])
        const pick = hope.slice(0, BEAM)
        const tally = s.links.tally()
        const toll = pick.map(i => tally(L.id[i]))
        return pick.length ? { s, L, bound, pick, toll, left: hope.slice(BEAM) } : null
      }).filter(p => p !== null)
      if (!plans.length) return path
      const { s, L, bound, pick, toll, left } = plans.reduce((p, q) => (q.toll[q.toll.length - 1] < p.toll[p.toll.length - 1] ? q : p))
      const other = sides[s === sides[0] ? 1 : 0]
      const at = new Map<number, number>()
      const next: Level = { id: [], cost: [], back: [] }
      const depth = s.levels.push(next) - 1
      s.where.push(at)
      for (const i of left) s.left.push([L.id[i], L.cost[i]])
      // 見込みのある順に読み、見つかった道に勝てない所まで来たら止める。
      for (let i = 0, size = NEAR_BATCH; i < pick.length && bound[pick[i]] < best; size *= NEAR_GROW) {
        live()
        const from = i++
        const before = from ? toll[from - 1] : 0
        while (i < pick.length && bound[pick[i]] < best && toll[i] - before <= size) i++
        const some = pick.slice(from, i)
        const lists = await s.links.of(some.map(k => L.id[k]))
        /** 今回、着いたか軽くなった記事(next の中の番号)。 */
        const fresh = new Set<number>()
        for (const k of some) {
          const u = L.id[k]
          for (const v of lists(u)) {
            if (v === s.home || (v !== s.end && !ok(v))) continue
            const c = L.cost[k] + (s.ahead ? g.step(u, v) : g.step(v, u))
            const old = at.get(v)
            if (old === undefined) {
              fresh.add(next.id.length)
              at.set(v, next.id.length)
              next.id.push(v)
              next.cost.push(c)
              next.back.push(k)
            } else if (c < next.cost[old]) {
              fresh.add(old)
              next.cost[old] = c
              next.back[old] = k
            }
          }
        }
        other.levels.forEach((o, j) => {
          if (depth + j < 2) return // 直接のリンクは数えない
          for (const n of fresh) {
            const k = other.where[j].get(next.id[n])
            if (k === undefined || next.cost[n] + o.cost[k] >= best) continue
            const mine = walk(s, depth, n)
            const rest = walk(other, j, k).slice(1)
            const whole = s.ahead ? [...mine.reverse(), ...rest] : [...rest.reverse(), ...mine]
            if (new Set(whole).size !== whole.length) continue
            best = next.cost[n] + o.cost[k]
            path = whole
          }
        })
      }
    }
  }

  /**
   * 銀河ごとに、そこの記事から side の先端の段を通って端まで、あと最低どれだけかかるか。
   * まだ見つかっていない道は、必ず先端の段か、読み残した記事へ 1 歩以上かけて入る(手前の段の
   * ほかの記事へ入る道は、もう見つけてある)。
   * 銀河の飛びは寄り道しても小さくならないので、先端へじかに入る一歩が最低になる。
   */
  private rest(side: Side): Float64Array {
    const { g } = this
    const L = side.levels[side.levels.length - 1]
    const inGalaxy = new Float64Array(g.places.length).fill(Infinity)
    const inMacro = new Map<number, number>()
    let least = Infinity
    const enter = (v: number, cost: number): void => {
      // 一歩の費用には着く記事の重みが入る。目的地の側の費用には、まだ足していない。
      const c = cost + (side.ahead ? 0 : g.fame(v))
      const q = g.galaxy[v]
      const { macro } = g.places[q]
      if (c < inGalaxy[q]) inGalaxy[q] = c
      if (c < (inMacro.get(macro) ?? Infinity)) inMacro.set(macro, c)
      if (c < least) least = c
    }
    L.id.forEach((v, i) => enter(v, L.cost[i]))
    for (const [v, cost] of side.left) enter(v, cost)
    return inGalaxy.map((c, q) => STEP + Math.min(c, (inMacro.get(g.places[q].macro) ?? Infinity) + HOP_NEAR, least + HOP_FAR))
  }
}

interface Level {
  id: number[]
  cost: number[]
  back: number[]
}

/** 片側から広げた段。ahead = 出発地から、リンクの向きに広げる側。 */
interface Side {
  links: Links
  home: number
  end: number
  ahead: boolean
  levels: Level[]
  where: Map<number, number>[]
  /** 1 段の上限(BEAM)を超えたために、見込みがあるのに読み残した記事と費用。 */
  left: [id: number, cost: number][]
}

/** 出会った記事から、その側の端まで。 */
function walk(s: Side, depth: number, i: number): number[] {
  const path: number[] = []
  for (let d = depth, k = i; d >= 0; k = s.levels[d].back[k], d--) path.push(s.levels[d].id[k])
  return path
}
