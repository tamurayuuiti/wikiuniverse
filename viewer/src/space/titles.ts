// src/space/titles.ts
// 銀河ごとの記事タイトル(近づいた銀河の分だけ、有名な順に少しずつ取得し、使われない銀河から捨てる)。

import { api } from '@/data/api'

const KEEP = 120
const RETRY_MS = 5000
/** 同時に頼む数。 */
const LANES = 4
/** 1 度目に読む数と、足りなくなるたびに広げる倍率。 */
const FIRST = 100
const GROW = 4

interface Names {
  /** 銀河の中の番号(有名な順)→ 題名。まだ読んでいない所は空く。 */
  list: string[]
  /** 先頭から続けて読めている数。 */
  upto: number
  pending: boolean
  retryAt: number
}

export class Titles {
  private readonly map = new Map<number, Names>()
  private lanes = 0
  private readonly tell: () => void

  /** tell は、取得が済んだときと、失敗してやり直せるようになったときに呼ぶ。 */
  constructor(tell: () => void) {
    this.tell = tell
  }

  /** 先頭から count 件のうち、読めている分。足りなければ続きを取り始める。n = 銀河の記事数。 */
  top(gal: number, n: number, count: number): string[] {
    const t = this.of(gal)
    const want = Math.min(n, count)
    if (t.upto < want) {
      let to = FIRST
      while (to < want) to *= GROW
      this.ask(gal, t, t.upto, Math.min(n, to))
    }
    return t.list.length > want ? t.list.slice(0, want) : t.list
  }

  /** 銀河の中の k 番目の題名(まだなら、その辺りを取り始めて null)。 */
  one(gal: number, n: number, k: number): string | null {
    const t = this.of(gal)
    if (t.list[k] === undefined) this.ask(gal, t, k, Math.min(n, k + 1))
    return t.list[k] ?? null
  }

  private of(gal: number): Names {
    let t = this.map.get(gal)
    if (t) this.map.delete(gal) // 最近使ったものを末尾へ
    else t = { list: [], upto: 0, pending: false, retryAt: 0 }
    this.map.set(gal, t)
    if (this.map.size > KEEP) this.map.delete(this.map.keys().next().value as number)
    return t
  }

  private ask(gal: number, t: Names, from: number, to: number): void {
    if (t.pending || this.lanes >= LANES || performance.now() < t.retryAt) return
    t.pending = true
    this.lanes++
    api.titles(gal, from, to).then(got => {
      got.names.forEach((x, i) => (t.list[got.from + i] = x))
      if (got.from <= t.upto) t.upto = Math.max(t.upto, got.from + got.names.length)
      return 0
    }).catch(() => {
      t.retryAt = performance.now() + RETRY_MS
      return RETRY_MS + 50
    }).then(wait => {
      t.pending = false
      this.lanes--
      setTimeout(this.tell, wait)
    })
  }
}
