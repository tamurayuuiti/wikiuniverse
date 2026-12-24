// tests/wiki.test.ts
// 画像の URL から、作者とライセンスの載っているページを求める。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { imagePage } from '../src/data/wiki.ts'

test('画像の出典: 縮小版・原寸・日本語の名前からページを求め、知らない形は null', () => {
  const page = 'https://ja.wikipedia.org/wiki/%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB:'
  const at = 'https://upload.wikimedia.org/wikipedia/'
  assert.equal(imagePage(`${at}commons/thumb/a/ab/Tokyo_ramen.jpg/330px-Tokyo_ramen.jpg`), `${page}Tokyo_ramen.jpg`)
  // 要約の API がいま返す形
  assert.equal(imagePage('https://thumb.wikimedia.org/wikipedia/commons/thumb/f/fc/Water_droplet.jpg/330px-Water_droplet.jpg?utm_source=ja.wikipedia.org'), `${page}Water_droplet.jpg`)
  assert.equal(imagePage(`${at}commons/a/ab/Water.svg?x=1`), `${page}Water.svg`)
  assert.equal(imagePage(`${at}ja/thumb/1/1f/%E6%98%9F.png/320px-%E6%98%9F.png`), `${page}%E6%98%9F.png`)
  assert.equal(imagePage('https://example.com/a.jpg'), null)
})
