// src/state/store.ts
// 画面の状態(React と描画エンジンの共有点)。
//
// 注意:
// - 書き換えは state/voyage.ts の操作からだけ行う(hover・started・playing は
//   エンジンも、読み込みの進み具合は App も書く)。エンジンは scene の変化を購読して動く。

import { create } from 'zustand'
import type { Article, Brief, Route } from '@/data/api'
import type { Atlas } from '@/data/atlas'

export type Scene =
  | { kind: 'universe'; stay?: boolean } // stay = 視点を動かさずに選択だけ外した
  | { kind: 'galaxy'; gal: number }
  | { kind: 'article'; article: Article }
  | { kind: 'route'; route: Route; at: number }

export type Hover =
  | { kind: 'star'; id: number; gal: number; title: string | null; x: number; y: number }
  | { kind: 'galaxy'; gal: number; x: number; y: number }
  | { kind: 'node'; index: number; x: number; y: number }

export interface State {
  atlas: Atlas | null
  progress: number
  fatal: string | null
  scene: Scene
  /** 直前までに訪れた記事(古い順)。 */
  trail: Brief[]
  hover: Hover | null
  /** 表示する分野。空ならすべて。 */
  fields: ReadonlySet<number>
  /** 航路の出発地として預かっている記事。 */
  origin: Brief | null
  playing: boolean
  busy: boolean
  notice: string | null
  started: boolean
  bare: boolean
}

export const useStore = create<State>()(() => ({
  atlas: null,
  progress: 0,
  fatal: null,
  scene: { kind: 'universe' },
  trail: [],
  hover: null,
  fields: new Set<number>(),
  origin: null,
  playing: false,
  busy: false,
  notice: null,
  started: false,
  bare: false,
}))
