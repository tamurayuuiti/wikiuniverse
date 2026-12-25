// src/ui/About.tsx
// 「このサイトについて」: 出典・ライセンス・外部との通信の説明。
//
// 注意:
// - 同じ内容の文書を public/license.txt に置き、データと一緒に配る。変えるときは両方を直す。
//   license.txt は、文字コードを伝えない配信先でも化けないように BOM を付けておく。

import { useRef } from 'react'
import type { ReactNode } from 'react'
import type { Atlas } from '@/data/atlas'
import { LICENSE_URL } from '@/data/wiki'

const REPO = 'https://github.com/tamurayuuiti/wikiuniverse'

function Out({ to, children }: { to: string; children: ReactNode }) {
  return <a href={to} target="_blank" rel="noreferrer">{children}</a>
}

/** ダンプの日付(YYYY-MM-DD)を「2026年9月2日」の形にする。 */
function day(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return `${y}年${m}月${d}日`
}

export function About({ atlas }: { atlas: Atlas }) {
  const box = useRef<HTMLDialogElement>(null)
  const { dump_date: date, n_articles: stars, n_links: links } = atlas.meta
  return (
    <>
      <button className="about-open" onClick={() => box.current?.showModal()}>このサイトについて</button>
      {/* 枠の外(背景)を押したら閉じる */}
      <dialog className="about" ref={box} aria-labelledby="about-title" onClick={e => e.target === box.current && box.current.close()}>
        <div>
          <h1 id="about-title">このサイトについて</h1>
          <p>
            ウィキペディア日本語版の記事 {stars.toLocaleString('ja-JP')} 件を星に見立て、
            記事どうしのリンク {links.toLocaleString('ja-JP')} 本をたどって旅するサイトです。
            個人が作った非公式のもので、ウィキメディア財団とは関係ありません。
          </p>
          <h2>出典とライセンス</h2>
          <ul>
            <li>
              記事名とリンクは、<Out to="https://ja.wikipedia.org/">ウィキペディア日本語版</Out>の
              {date ? `${day(date)}時点の` : ''}<Out to="https://dumps.wikimedia.org/jawiki/">公開データ</Out>から取り出しました。
              その後の編集は反映されていません。
            </li>
            <li>
              銀河への分類と名前、星の配置、近い星、航路は、このサイトが計算して作ったものです。
              元の記事と同じ <Out to={LICENSE_URL}>CC BY-SA 4.0</Out> で利用できます。
            </li>
            <li>
              要約と引用文は、記事や航路を開いたときにウィキペディアから読み込みます(おまかせの航路の引用文の多くは、データに含めた抜粋です)。どちらも CC BY-SA 4.0 です。
              執筆者は、各記事の履歴で確かめられます。
            </li>
            <li>画像の作者とライセンスは、画像ごとに異なります。画像を押すと確かめられます。</li>
            <li>
              <Out to={REPO}>プログラム</Out>は MIT License です。
              <Out to="license.txt">ライセンスの詳細</Out> ・ <Out to="third-party.txt">使用しているソフトウェア</Out>
            </li>
          </ul>
          <h2>通信について</h2>
          <p>
            記事や航路を開くと、要約・引用文・画像を読むために、お使いのブラウザがウィキペディアと直接通信します。
            このサイトは Cookie もアクセス解析も使っていませんが、配信元には通常のアクセス記録が残ることがあります。
          </p>
          <form method="dialog"><button className="main">閉じる</button></form>
        </div>
      </dialog>
    </>
  )
}
