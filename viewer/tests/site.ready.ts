// tests/site.ready.ts
// 公開する直前の静的サイトに、画面と、その画面が読めるデータが揃っているかを確かめる。
//
//   node tests/site.ready.ts <サイトのディレクトリ>

import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { FORMAT } from '../src/data/site/library.ts'
import type { Head } from '../src/data/site/library.ts'

const LIMIT = 1e9   // GitHub Pages の上限(サイト全体)

const [site] = process.argv.slice(2)
const html = await readFile(join(site, 'index.html'), 'utf8')
const parts = [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(m => m[1])
assert.ok(parts.some(p => p.endsWith('.js')), '画面のプログラムがありません')
for (const p of [...parts, 'license.txt', 'third-party.txt']) await stat(join(site, p))

const head = JSON.parse(await readFile(join(site, 'site.json'), 'utf8')) as Head
assert.equal(head.format, FORMAT, `画面が読めるデータの形式は ${FORMAT} です`)
const data = join(site, 'd', head.version)
for (const k of Array(head.trips).keys()) await stat(join(data, `trips.${k}.bin`))
for (const name of ['universe.json', 'indeg.bin', 'cross.bin', 'hop.bin', 'forms.bin', 'first.bin', 'seat.bin', 'picks.json']) await stat(join(data, name))
for (const [name, sizes] of Object.entries(head.shelves)) {
  await stat(join(data, `${name}.idx`))
  for (const [k, size] of sizes.entries()) assert.equal((await stat(join(data, `${name}.${k}.bin`))).size, size, `${name}.${k}.bin の大きさ`)
}

let total = 0
let files = 0
for (const e of await readdir(site, { recursive: true, withFileTypes: true })) {
  if (!e.isFile()) continue
  total += (await stat(join(e.parentPath, e.name))).size
  files++
}
assert.ok(total < LIMIT, `合計 ${Math.round(total / 1e6)} MB が上限を超えています`)
console.log(`公開できます: ${files} ファイル ${Math.round(total / 1e6)} MB / 版 ${head.version} / ダンプ ${head.dump_date ?? '不明'}`)
