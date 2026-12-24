// src/ui/rehearse.ts
// 道具の下準備: 旅が始まると現れる道具を、導入の間に見えない濃さで 1 度だけ描いておく。
//
// 注意:
// - 書体の読み込みと、角丸・文字の影などを GPU で描く準備は、初めて使うときに行われる。
//   記事へ飛ぶ途中で行うと数コマ止まるので、先に済ませる。
// - 道具と同じ class を使うので、見た目(index.css)を変えても、ここを直す必要はない。

/** 導入の星が出そろい、画質の見きわめ(engine.ts)も終わったころ。 */
const WAIT_MS = 2200
/** 描かれるのを待って片付けるまで。 */
const STAY_MS = 500

const SAMPLE = `
<div class="busy"></div>
<aside class="panel">
  <button class="crumb"><i></i>地理<span>›</span>日本</button>
  <h1>星の名前</h1>
  <div class="lead"><p>記事の冒頭の文。ABC 0123</p><small>出典: <a>CC BY-SA 4.0</a> ・ <a>記事を読む ↗</a></small></div>
  <div class="acts"><button class="main">ここから航路を引く</button><button disabled>ここを目的地にする</button></div>
  <h2>近い星</h2>
  <p class="none">近い星を読んでいます</p><p class="sub">道を探しています</p>
  <ol class="kin"><li><button class="hot"><i></i><span class="t">記事</span><span class="s">互いに言及 ・ 共通: 記事</span></button></li></ol>
  <ol class="stops"><li class="here"><div class="leg"><q>前の<mark>記事</mark></q></div><button><i></i><span class="t">記事</span></button></li></ol>
  <p class="count">1,234</p>
</aside>
<div class="legend"><button><i></i>分野</button></div>
<div class="dock"><div class="tools"><button>宇宙全体</button><button>どこかへ</button></div><nav class="trail"><button><i></i><span>記事</span></button></nav></div>
<div class="tip"><b>記事</b><span>銀河</span></div>`

/** started は、もう旅が始まったか(始まっていれば、本物が描かれるので要らない)。 */
export function rehearse(started: () => boolean): void {
  window.setTimeout(() => {
    if (started()) return
    const e = document.createElement('div')
    e.className = 'rehearsal'
    e.inert = true
    e.ariaHidden = 'true'
    e.innerHTML = SAMPLE
    document.body.append(e)
    window.setTimeout(() => e.remove(), STAY_MS)
  }, WAIT_MS)
}
