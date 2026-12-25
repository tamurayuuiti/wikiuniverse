// src/data/reason.ts
// 「なぜ繋がるのか」: 記事の本文から、次の記事へのリンクが書かれた一文を取り出す。
//
// 注意:
// - 本文は Wikipedia の現在の版を読む。航路は取得済みのダンプから引くため、その後に
//   書き換えられた文は見つからない(null を返し、画面でそう伝える)。
// - 航路のリンクには脚注の中のものも含まれる。本文に無ければ脚注から探し、note で区別する。
// - 本文は大きい(長い記事で数 MB)。同時に読むのは 2 件までにし、待つ人がいなくなったら
//   途中でもやめる。
// - sentenceAt は DOM に依存しない(単体テストの対象)。

export interface Reason {
  before: string
  word: string
  after: string
  /** 文が載っている節の見出し(冒頭なら空)。 */
  section: string
  /** 本文ではなく、脚注にある。 */
  note?: boolean
}

const OPEN = '\u0001'
const CLOSE = '\u0002'
const REACH = 58
const NOISE = '.navbox, .reflist, .references, .ambox, .metadata, .mw-ref, sup.reference, style, .mw-editsection'

/** OPEN〜CLOSE で印を付けた語を含む一文。長い文は語の前後だけを残す。 */
export function sentenceAt(marked: string): Omit<Reason, 'section'> | null {
  const text = marked.replace(/\[(?:注釈?|注)? ?\d+\]/g, '').replace(/\s+/g, ' ')
  const i = text.indexOf(OPEN)
  const j = text.indexOf(CLOSE)
  if (i < 0 || j < i) return null
  let before = text.slice(0, i)
  let after = text.slice(j + 1)
  before = before.slice(before.lastIndexOf('。') + 1).trimStart()
  const end = after.indexOf('。')
  if (end >= 0) after = after.slice(0, end + 1)
  after = after.trimEnd()
  if (before.length > REACH) before = `…${before.slice(-REACH)}`
  if (after.length > REACH) after = `${after.slice(0, REACH)}…`
  return { before, word: text.slice(i + 1, j), after }
}

// ---- 取得 -------------------------------------------------------------------

const BASE = 'https://ja.wikipedia.org'
const plain = (t: string): string => t.replace(/_/g, ' ')

let running = 0
const waiting: (() => void)[] = []

async function turn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (running >= 2) await new Promise<void>(go => waiting.push(go))
  running++
  try {
    signal.throwIfAborted()
    return await work()
  } finally {
    running--
    waiting.shift()?.()
  }
}

async function readPage(title: string, signal: AbortSignal): Promise<Document> {
  const res = await fetch(`${BASE}/api/rest_v1/page/html/${encodeURIComponent(title.replace(/ /g, '_'))}`, { signal })
  if (!res.ok) throw new Error(String(res.status))
  return new DOMParser().parseFromString(await res.text(), 'text/html')
}

/** この記事へ転送される別名(本文のリンクは別名で書かれていることが多い)。 */
async function readAliases(title: string, signal: AbortSignal): Promise<string[]> {
  const q = new URLSearchParams({
    action: 'query', titles: title, redirects: '1', prop: 'redirects', rdlimit: '500', rdprop: 'title',
    format: 'json', formatversion: '2', origin: '*',
  })
  const res = await fetch(`${BASE}/w/api.php?${q}`, { signal })
  if (!res.ok) throw new Error(String(res.status))
  const j = (await res.json()) as { query?: { pages?: { title: string; redirects?: { title: string }[] }[] } }
  const page = j.query?.pages?.[0]
  return page ? [page.title, ...(page.redirects ?? []).map(r => r.title)] : []
}

/** 脚注ひとつの中身(本文へ戻る印は含まない)。 */
const NOTE = '.mw-reference-text'

/** 地の文を優先し、表や脇の囲みは後に回す。 */
function weight(a: Element): number {
  if (a.closest('table')) return 3
  if (a.closest('p')) return 0
  if (a.closest('li, dd')) return 1
  return 2
}

function find(doc: Document, names: Set<string>): Reason | null {
  const links = [...doc.querySelectorAll('a[rel~="mw:WikiLink"]')]
    .filter(a => names.has(plain(a.getAttribute('title') ?? '')) && a.textContent.trim())
  for (const a of links.filter(a => !a.closest(NOISE)).sort((a, b) => weight(a) - weight(b))) {
    const s = quote(a, a.closest('p, li, dd, dt, td, th, figcaption, caption'))
    if (s) return { ...s, section: a.closest('section')?.querySelector('h2, h3, h4')?.textContent.trim() ?? '' }
  }
  for (const a of links) {
    const s = quote(a, a.closest(NOTE))
    if (s) return { ...s, section: '', note: true }
  }
  return null
}

/** block の中で、リンク a を含む一文。 */
function quote(a: Element, block: Element | null): Omit<Reason, 'section'> | null {
  if (!block) return null
  a.setAttribute('data-hit', '')
  const copy = block.cloneNode(true) as Element
  a.removeAttribute('data-hit')
  copy.querySelectorAll(NOISE).forEach(e => e.remove())
  copy.querySelectorAll('ul, ol, dl').forEach(e => e.querySelector('[data-hit]') ?? e.remove())
  const hit = copy.querySelector('[data-hit]')
  if (!hit) return null
  hit.textContent = OPEN + hit.textContent + CLOSE
  return sentenceAt(copy.textContent)
}

interface Job {
  answer: Promise<Reason | null>
  stop: AbortController
  /** 答えを待っている数(読み終えたら Infinity)。 */
  waiting: number
}

const cache = new Map<string, Job>()

/**
 * from の本文で to に触れている一文。見つからなければ null、読めなければ例外。
 * signal で待つのをやめ、誰も待たなくなったら読むのもやめる。
 */
export function fetchReason(from: string, to: string, signal: AbortSignal): Promise<Reason | null> {
  const key = `${from}\n${to}`
  const start = (): Job => {
    const stop = new AbortController()
    const answer = turn(stop.signal, async () => {
      const doc = await readPage(from, stop.signal)
      const direct = find(doc, new Set([to]))
      if (direct && !direct.note) return direct
      // 本文では別名で書かれているかもしれない。
      return find(doc, new Set([to, ...await readAliases(to, stop.signal)]))
    })
    const made = { answer, stop, waiting: 0 }
    cache.set(key, made)
    answer.then(() => (made.waiting = Infinity), () => drop(made)) // 通信の失敗は、次に開いたときにやり直す
    if (cache.size > 300) cache.delete(cache.keys().next().value as string)
    return made
  }
  const drop = (j: Job): void => {
    if (cache.get(key) === j) cache.delete(key)
  }
  const job = cache.get(key) ?? start()
  job.waiting++
  signal.addEventListener('abort', () => {
    if (--job.waiting > 0) return
    drop(job)
    job.stop.abort()
  }, { once: true })
  return job.answer
}
