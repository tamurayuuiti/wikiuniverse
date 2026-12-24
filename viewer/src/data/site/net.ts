// src/data/site/net.ts
// 静的ファイルの取得。ファイルの一部だけを Range で読む。
//
// 注意:
// - 部分取得に応えない配信先では、ファイル全体を 1 度だけ読んで切り出す(1 ファイル
//   8 MB 以下。wu/atlas/site.py の FILE_MAX)。
// - 圧縮した応答に対する部分取得は、位置の数え方が変わるので使わない(ブラウザは
//   Range を付けると圧縮なしを求めるが、応答を見て確かめる)。

import type { Read } from './shelf.ts'

const TRIES = 4

class Gone extends Error {}

const pause = (ms: number): Promise<void> => new Promise(go => setTimeout(go, ms))

const RENEWED = 'データが新しくなったようです。ページを読み込み直してください'

/** 混雑や瞬断は間をおいてやり直す。missing = ファイルが無いときの案内。 */
export async function get(url: string, init?: RequestInit, missing = RENEWED): Promise<Response> {
  for (let k = 1; ; k++) {
    const res = await fetch(url, init).catch(() => null)
    if (res?.ok) return res
    if (res && res.status !== 429 && res.status < 500) {
      throw new Gone(res.status === 404 ? missing : `データを読めませんでした(${res.status})`)
    }
    if (k === TRIES) throw new Error('通信できませんでした。接続を確かめて、もう一度お試しください')
    await pause(300 * 2 ** k * (0.7 + 0.6 * Math.random()))
  }
}

export function reader(base: string): Read {
  const whole = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()
  let partial = true

  const all = (file: string): Promise<Uint8Array<ArrayBuffer>> => {
    let p = whole.get(file)
    if (!p) {
      p = get(base + file).then(r => r.arrayBuffer()).then(b => new Uint8Array(b))
      whole.set(file, p)
      p.catch(() => whole.delete(file))
    }
    return p
  }

  return async (file, from, to) => {
    if (from === undefined || to === undefined) {
      const b = await all(file)
      whole.delete(file) // 使う側が読み終えた形で持つ
      return b
    }
    if (partial && !whole.has(file)) {
      try {
        const res = await get(base + file, { headers: { Range: `bytes=${from}-${to - 1}` } })
        if (res.status === 206 && !/gzip|br|zstd/.test(res.headers.get('Content-Encoding') ?? '')) {
          const b = new Uint8Array(await res.arrayBuffer())
          if (b.length === to - from) return b
        }
        partial = false
        void res.body?.cancel().catch(() => undefined)
      } catch (e) {
        if (e instanceof Gone) throw e
        // 応答は来たのに読み取れない(部分と圧縮の食い違い)ときも、全体を読んで続ける。
      }
    }
    return (await all(file)).subarray(from, to)
  }
}
