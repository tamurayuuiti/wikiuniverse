// tests/reason.test.ts
// 「なぜ繋がるのか」の一文の切り出し(DOM に依存しない部分)。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sentenceAt } from '../src/data/reason.ts'

const hit = (s: string) => s.replace('<', '\u0001').replace('>', '\u0002')

test('語を含む一文だけを取り出し、脚注の番号を落とす', () => {
  assert.deepEqual(sentenceAt(hit('前の文。麺は<湯>で茹でる[29]。\n次の文。')), { before: '麺は', word: '湯', after: 'で茹でる。' })
})

test('句点の無い箇条書きは全体を、長い文は語の前後だけを残す', () => {
  assert.deepEqual(sentenceAt(hit(' <武内伸> - 評論家')), { before: '', word: '武内伸', after: ' - 評論家' })
  const s = sentenceAt(hit(`${'あ'.repeat(200)}<語>${'い'.repeat(200)}。`))
  assert.ok(s && s.before.length === 59 && s.before.startsWith('…') && s.after.length === 59 && s.after.endsWith('…'))
})

test('印が無ければ null', () => {
  assert.equal(sentenceAt('何もない。'), null)
})
