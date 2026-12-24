// src/state/store.ts
// 画面の状態(React と描画エンジンの共有点)。
//
// 注意:
// - 書き換えは state/voyage.ts の操作からだけ行う(hover・started・playing は
//   エンジンも、読み込みの進み具合は App も書く)。エンジンは scene の変化を購読して動く。

import { create } from 'zustand'
import type { Article, Brief, Plan, Stop } from '@/data/api'
import type { Atlas } from '@/data/atlas'

/** 記事の眺め。行き先が決まった時点で見せ、中身(関連記事など)は届いたら足す。 */
export interface ArticleScene {
  kind: 'article'
  /** 題名は、星を直に選んだときは少し遅れて届く(それまで空)。 */
  article: Brief
  detail: Article | null
  /** 中身を読めなかった。 */
  lost?: boolean
}

/** 航路の眺め。at = いまいる駅(-1 は、出発前に全体を眺めているところ)。 */
export interface RouteScene {
  kind: 'route'
  plan: Plan
  pick: number
  at: number
}

export type Scene =
  | { kind: 'universe'; stay?: boolean } // stay = 視点を動かさずに選択だけ外した
  | { kind: 'galaxy'; gal: number }
  | ArticleScene
  | RouteScene

export type Hover =
  | { kind: 'star'; id: number; gal: number; title: string | null; x: number; y: number }
  | { kind: 'galaxy'; gal: number; x: number; y: number }
  | { kind: 'node'; index: number; x: number; y: number }
  | { kind: 'stop'; index: number; x: number; y: number }

/** 2 つの主軸: 星図(眺める・さがす)と航路(2 つの記事をつなぐ)。 */
export type Mode = 'map' | 'route'

export interface State {
  atlas: Atlas | null
  progress: number
  fatal: string | null
  mode: Mode
  scene: Scene
  /** 直前までに訪れた記事(古い順)。 */
  trail: Brief[]
  hover: Hover | null
  /** 表示する分野。空ならすべて。 */
  fields: ReadonlySet<number>
  /** 航路の両端。両方そろうと航路を引く。 */
  from: Brief | null
  to: Brief | null
  /** 最後に見ていた航路(星図へ寄り道しても戻れるように)。 */
  last: RouteScene | null
  /** 案内で指している、別の道。 */
  preview: number | null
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
  mode: 'map',
  scene: { kind: 'universe' },
  trail: [],
  hover: null,
  fields: new Set<number>(),
  from: null,
  to: null,
  last: null,
  preview: null,
  playing: false,
  busy: false,
  notice: null,
  started: false,
  bare: false,
}))

export const stopsOf = (r: RouteScene): Stop[] => r.plan.options[r.pick].stops
