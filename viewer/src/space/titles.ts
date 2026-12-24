// src/space/titles.ts
// 銀河ごとの記事タイトル(近づいた銀河の分だけ取得し、使われないものから捨てる)。

import { api } from '@/data/api'

const KEEP = 40
const RETRY_MS = 5000

export class Titles {
  private readonly map = new Map<number, string[]>()
  private readonly pending = new Set<number>()
  private readonly retryAt = new Map<number, number>()
  private readonly tell: () => void

  /** tell は、取得が済んだときと、失敗してやり直せるようになったときに呼ぶ。 */
  constructor(tell: () => void) {
    this.tell = tell
  }

  /** 取得済みなら返す。無ければ取得を始めて null を返す。 */
  get(gal: number): string[] | null {
    const t = this.map.get(gal)
    if (t) {
      this.map.delete(gal) // 最近使ったものを末尾へ
      this.map.set(gal, t)
      return t
    }
    if (this.pending.size < 4 && !this.pending.has(gal) && performance.now() > (this.retryAt.get(gal) ?? 0)) {
      this.pending.add(gal)
      api
        .titles(gal)
        .then(v => {
          this.map.set(gal, v)
          if (this.map.size > KEEP) this.map.delete(this.map.keys().next().value as number)
          return 0
        })
        .catch(() => {
          this.retryAt.set(gal, performance.now() + RETRY_MS)
          return RETRY_MS + 50
        })
        .then(wait => {
          this.pending.delete(gal)
          setTimeout(this.tell, wait)
        })
    }
    return null
  }
}
