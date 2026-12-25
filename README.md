# wikiuniverse — jawiki 全記事グラフ「宇宙/銀河団/銀河/記事」可視化ツールキット

**公開サイト**: <https://tamurayuuiti.github.io/wikiuniverse/>(記事を星として眺め、記事から記事へのリンクの航路をたどれる)

**検証課題**: 「実際の jawiki グラフは、内部結合が強く・外部結合が弱く・計算的に独立させやすい単位に分割できるか?」

検証結果と数値の正典 → [`results/SUMMARY.md`](results/SUMMARY.md)(判定: **B 条件付きで有望**、確定条件は同 §9)。
環境構築・データ取得・パイプライン実行・座標出版の手順 → [`LOCAL_SETUP.md`](LOCAL_SETUP.md)。

## 設計原則

1. **3 層分離**: 保存層(全ノード・全エッジ)/ レイアウト層(smart 剪定・ハブ抑制した近似グラフ)/ 描画層(LOD・間引き)
2. **低 RAM ストリーミング**: 巨大 dict / NetworkX 全読み込みを避け、
   - タイトル結合は blake2b64 ハッシュ + ソート済み配列 `searchsorted`
   - エッジは int32 ペアの生バイナリ(`edges_ns0.bin`)+ memmap
   - SQL ダンプはチャンク逐次解析(チェックポイント resume 付き)
   - igraph は **バッチ add_edges + malloc_trim**、Leiden は **igraph ネイティブ engine**(leidenalg の 2 倍メモリ効率)
3. **再現性**: dump 日付・シード(42)・パラメータ・実行時間をすべて `meta.json` / `metrics.json` に記録

## パイプライン実行(正準エントリ)

取得 → 前処理 → グラフ/コミュニティ → 銀河カタログ → 座標 → 出版の正式チェーンは、
**ステージレジストリ + ランナー**で機械実行できる(2026-10-02〜)。各ステージは
入出力契約(成果物キー)・パラメータ仕様・分類(canonical/optional/audit/experiment)を
宣言し、ランナーが実行計画(run/skip/missing-input)・fail-fast 案内・実行台帳
(`data/manifests/*.json`: ステージ毎の解決パラメータ・所要時間・バージョン・git 状態)を担う。

```bash
python -m wu stages                     # 登録済みステージと入出力契約の一覧
python -m wu plan all       # 実行計画(dry-run。副作用なし)
python -m wu run all        # 正式チェーンの一括実行(resume: 生成物ありは skip)
python -m wu run layout_global layout_local publish --run <RUN>
                                        # 部分的な実行(座標 run の生成 → 出版)
python -m wu run audit_layout   # 読み取り専用監査もステージ
python -m wu run all --config configs/canonical.json \
    --set layout_global.r_expo=0.3333   # 実験腕: 設定ファイル + パラメータ上書き
```

- **設定の優先度**: ステージ既定 < `configs/canonical.json` の defaults < stages.<name>
  < `--set <stage>.<key>=<value>`。正典 run 名は `configs/publish.json`
  (`ACTIVE_LAYOUT_RUN` の単一の真実源。採用切替は同ファイルの編集 + commit)。
- **resume**: 宣言 outputs が全て存在するステージは skip(作り直しは `--force`)。
  入力が無い場合は「どの成果物が・どのステージ/コマンドで生成できるか」を示して停止する。
- **実験(腕)の作法**: 同じ入力 → `--set`/`--config` でパラメータだけ変える →
  別 run/別 tag の生成物 → メタ比較。ビット同一が要求される既定腕
  (例: `layout_global.r_expo=0.5`、`layout_local.fr_mode` の ml 既定)は回帰テストが担保する。
- 以降の各セクションのコマンドはすべて canonical 形式(`python -m wu run <stage>` と、
  ステージ化していない研究/実験コマンド `python -m wu <sub>`)。
  GUI 等の将来の別インターフェースもランナー API(plan/execute)へ直接接続できる。


## リポジトリ構成(Git 追跡対象)

```
wikiuniverse/
├── README.md              # 本書(概要・全工程のコマンド・指標定義)
├── LOCAL_SETUP.md         # 環境構築・データ取得・フルパイプライン・座標 run 運用
├── LICENSE                # プログラムのライセンス(MIT)
├── PROVENANCE.json        # 基準ダンプ(2026-09-02 版)の SHA-256
├── requirements.txt       # Python 依存(検証バージョン準拠)
├── configs/               # 設定(追跡ファイル = 単一の真実源。macros.json = 銀河団の名前と分野)
│   ├── canonical.json     #   正式パイプラインの正準パラメータ(shared/defaults/stages)
│   ├── publish.json       #   出版中の正典座標 run 名(ACTIVE_LAYOUT_RUN の真実源)
│   ├── fields.json        #   分野の一覧と色
│   └── macros.json        #   銀河団の名前・分野と、結びつける目印の記事
├── wu/                    # 本体パッケージ(ライブラリ + パイプライン基盤)
│   ├── paths.py           # ★ データ配置の単一の真実源(Dirs。docstring に data/ ツリー
│   │                      #   全体・4 分類・run/tag 命名規約。ACTIVE_LAYOUT_RUN は
│   │                      #   configs/publish.json から読む)
│   ├── pipeline/          # パイプライン基盤(2026-10-02〜)
│   │   ├── artifacts.py   #   成果物レジストリ(キー → パス解決 = ファイル契約の真実源)
│   │   ├── stage.py       #   ステージ宣言(Param/Stage/Ctx)とレジストリ
│   │   ├── config.py      #   設定マージ(既定 < defaults < stages < --set)と検証
│   │   └── runner.py      #   plan(run/skip/missing-input)・execute・manifest 台帳
│   ├── stages/            # ステージ実体(import 順 = canonical チェーン順)
│   │   ├── ingest.py      #   download / parse / edges / categories / body_edges
│   │   ├── stats.py       #   stats(全グラフ次数統計)
│   │   ├── community.py   #   dedup / detect / subdivide / metrics / cluster / export
│   │   │                  #   (+ prune = レイアウト用グラフの実験腕)
│   │   ├── catalog.py     #   purity / catalog(data/final/ 台帳)
│   │   ├── layout.py      #   layout_global / layout_local(並列ランチャ経由)/ recompose
│   │   ├── publish.py     #   publish(data/atlas/ への出版)/ site(静的サイトの生成)
│   │   └── audit.py       #   audit_atlas / audit_names / audit_layout(読み取り専用)
│   ├── dumpio.py          # ダウンロード(resume/並列)、gz ストリーム、json I/O、now_iso
│   ├── sqlparse.py        # page/linktarget/redirect のストリーミング解析 → parsed/
│   ├── xmlparse.py        # pages-articles XML → 本文 [[リンク]] 抽出(body_edges)
│   ├── catparse.py        # categorylinks → 記事×カテゴリ対(categories)
│   ├── buildedges.py      # pagelinks → 解決済み ns0 エッジ(ベクトル化 join、チェックポイント)
│   ├── stats.py           # 全グラフ次数統計・ハブ検出(チャンク bincount)
│   ├── atlas/             # ビューア公開面
│   │   ├── build.py       #   出版(台帳 + 全記事の星 + 検索・リンク索引、SCHEMA_VERSION 付き)
│   │   ├── shape.py       #   銀河の形づくり(渦巻・楕円・不規則)
│   │   ├── quotes.py      #   「なぜ繋がるのか」の一文を、ダンプの本文から抜き出す
│   │   ├── seats.py       #   星の席(番号と小さな表から位置を計算する)と、記事の割り当て
│   │   ├── naming.py      #   表示名・検索の正規化・「交差点」記事の規則
│   │   ├── query.py       #   検索・関連記事・航路(HTTP 非依存)
│   │   ├── kin.py         #   全記事の関連記事をまとめて解く(静的サイト用)
│   │   ├── site.py        #   静的サイト用データの生成(サーバ無しで動く公開物)
│   │   └── serve.py       #   ローカル配信サーバ(`python -m wu serve`)
│   ├── community/         # コミュニティ検出と銀河カタログの実装本体
│   │   ├── fullgraph.py   #   フルグラフ Leiden(cmd_dedup/detect/subdivide/metrics/
│   │   │                  #   cluster/export/prune。ステージが参数付きで委譲)
│   │   ├── analysis.py    #   Leiden エンジンと指標の共有ライブラリ(igraph/leidenalg)
│   │   ├── purity.py      #   カテゴリ純度(purity v2)
│   │   └── catalog.py     #   銀河/マクロ台帳 + 命名キュレーション(data/final/)
│   ├── layout/            # 座標生成の実装本体
│   │   ├── macro_affinity.py # 銀河団の配置(規模補正した親和度)
│   │   ├── layout_global.py # マクロ+銀河の 3D 配置(spill 構造保証・cone 散布)
│   │   ├── layout_local.py # 銀河内記事座標(モジュール CLI = バッチ/job-spec/preview)
│   │   ├── force.py       #   その力の計算(FR 3D。近くは 1 組ずつ、遠くは組の重心で)
│   │   ├── parallel.py    #   並列ランチャ(LPT 分割・テレメトリ・走査なしマージ)
│   │   └── recompose.py   #   記事座標の run 間再構成
│   ├── audit/             # 読み取り専用監査(再計算なし・書き込みなし)
│   │   ├── atlas.py       #   公開面の整合
│   │   ├── names.py       #   命名内訳 + ラベルテンプレ
│   │   └── layout.py      #   座標 run の spill/平坦度/重心配置率
│   ├── experiments/       # 研究・実験系(canonical チェーン外)
│   │   ├── subsets.py     #   ID窓 / BFS サブセット抽出(第1期研究系)
│   │   ├── subset_analysis.py # 1 サブセットの端到解析(sweep→選択→レポート)
│   │   ├── hubsup.py      #   ハブ抑制(次数予算剪定・メガハブ端除外)
│   │   ├── report.py      #   プロット(matplotlib)+ Markdown レポート
│   │   └── compare_body_vs_pagelinks.py # 本文次数 vs pagelinks 次数の対比較
│   └── cli.py             # python -m wu <sub>(serve/stages/plan/run + subset-id/subset-bfs/analyze)
├── tests/                 # スクリプト式テスト 13 本(ネットワーク不要。synth_data/ は
│                          #   実行時再生成。役割分担は各ファイルの docstring 参照)
│   ├── fixture.py               # 共有 fixture ビルダー(60 記事の偽ダンプ)
│   ├── test_pipeline_core.py    # 基盤(レジストリ/設定/runner/manifest/fail-fast)
│   ├── test_stages_ingest.py    # 前段ステージの契約(runner 経由・resume・パラメータ流通)
│   ├── test_stages_chain.py     # 正式チェーン 15 段のランナー E2E(fixture → publish)
│   ├── test_stage_rexpo.py      # 半径則の実験腕(--r-expo: 0.5=従来ビット同一 / 1/3)
│   ├── test_catalog.py          # 統合スイート(全チェーン + レイアウト/ローカル/並列/
│   │                            #   監査/リンク往復/cp932 の単体節)
│   ├── test_force.py            # 銀河の中の力の計算(総当たりとの突き合わせ)
│   ├── test_atlas.py            # 公開面(出版・検索・関連・航路・HTTP・銀河団の配置)
│   ├── test_site.py             # 静的サイト(書き出しと、ブラウザ側の読み手との照合)
│   └── test_synthetic / test_paths / test_bodylinks / test_catlinks / test_subdivide
├── viewer/                # React+TS+WebGL2 ビューア
├── notebooks/poc_colab.ipynb  # Colab 実行版 PoC ノートブック(閲覧用)
└── results/SUMMARY.md     # ★ 評価レポート(最新状態・テーマ別)
```

### データ生成物(`--base data` 既定、Git 追跡対象外)

パイプラインの生成物はすべて `data/` 配下(工程別分離):

```
data/
├── dump/        # [原始] Wikipedia ダンプ(再取得可)
├── parsed/      # [中間] page/linktarget/redirect 解析 → articles.parquet, hash 表, rd_map
├── graph/       # [中間] edges_ns0.bin(有向 142.4M)/ edges_undirected_unique.bin(108.2M)/
│   │            #   edges_body_*(本文リンク)/ indeg・outdeg / catlinks 系 / 統計・チェックポイント
│   └── subsets/ # [中間] サブセット切り身(subset-bfs / subset-idwin)
├── community/   # [成果] Leiden 出力
│   └── full/    #   フルグラフ run: membership_<tag>.npy, pairs, metrics, purity, clusters(L2)
├── final/       # [成果=契約] 銀河/マクロ台帳(build_galaxy_catalog → galaxies/macros/pairs)
│                #   + macro_label_overrides.json(任意 = この分割だけの銀河団ラベルの上書き)
├── layout/      # [成果] 座標 run。1 run = 1 ディレクトリ(命名 <YYYYMMDD>_<slug>)
│   └── <run>/   #   macro/galaxy/article_positions.parquet + layout_meta + preview + shards
├── atlas/       # [成果=配信] ビューア公開面: universe.json + stars.bin + index/(サーバ専用)
├── site/        # [中間] 静的サイト。中身をそのまま置けば動く(atlas/ と viewer から再生成できる)
└── manifests/   # [中間] ランナーの実行台帳(`wu run` 1 回 = 1 JSON、追加専用。
                 #   ステージ・解決パラメータ・所要時間・バージョン・git 状態の来歴)
```

**`wu/paths.py` がデータ配置の単一の真実源**(Dirs)。公開中の正典 run 名は
`configs/publish.json`(`ACTIVE_LAYOUT_RUN` はここから読み込まれる)。
スクリプトはパスを手組みせず `Dirs` を使う。ファイル別の分類(原始・中間・成果・キャッシュ)・
community の tag 規約・run の命名と採用手順は paths.py docstring と LOCAL_SETUP.md §1/§6 が正。
実験結果の要約は `results/SUMMARY.md` に集約する(run 別の個別レポートは作らない)。

## 使い方(サブセット解析)

```bash
pip install -r requirements.txt   # numpy scipy pandas pyarrow matplotlib igraph leidenalg

BASE=data   # 作業ディレクトリ(dump ~1.2GB + edges ~1.2GB が生成される)

python3 -m wu --base $BASE run download       # 約 6.3GB(一部だけ: --set download.files=page,redirect,linktarget,pagelinks)
python3 -m wu --base $BASE run parse
python3 -m wu --base $BASE run edges          # ~4分 (2vCPU) → edges_ns0.bin (1.14GB)
python3 -m wu --base $BASE run stats          # 全グラフ次数・ハブ統計

# サブセット(例: 地理系 BFS 10万ノード)
python3 -m wu --base $BASE subset-bfs \
  --seeds "東京都,大阪府,京都府,北海道,福岡県,愛知県,宮城県,広島県,新潟県,長野県,日本の地理,市町村" \
  --max-nodes 100000 --cap 60 --hops 4 --max-in-degree 10000 --name bfs_geo_100k

# 解析(Leiden スイープ → 指標 → ハブ → L2 階層 → レポート)
# 既定出力先: data/community/<subset名>(--out-dir で変更可)
python3 -m wu --base $BASE analyze --subset bfs_geo_100k \
  --resolutions 0.5,1.0,2.0 --engine igraph

# レイアウト用グラフ実験
#   smart 次数予算剪定(推奨): --degree-budget 40 --degree-budget-mode smart
#   従来型(破砕するので非推奨): --degree-budget 40 --degree-budget-mode both
#   ハブ重み: --hub-weight log|deg1|deg0.5
```

## 全グラフ Leiden(全 1.45M ノードのコミュニティ分割 → 銀河/銀河団)

`python -m wu run <stage>`(工程別ステージ制、各段階がディスクに保存され再開可能。
tag/run 等は共通フラグ(`--galaxy-tag` 等)、ステージ固有値は `--set <stage>.<key>=<値>`):

```bash
# 0) スモーク(数分): 先頭 500 万エッジで動作確認 → 本番前に membership_res*.npy を削除するか --force
python -m wu run dedup
python -m wu run detect --set detect.max_edges=5000000 --set detect.force=true

# 1) 無向一意化: 142.4M 有向 → 108.2M 無向一意(約 20 秒)
python -m wu run dedup

# 2) 検出: igraph ネイティブ Leiden(約 4 分、RAM ピーク 8.5GB)
#    複数 resolution は 1 回の起動でまとめて実行(グラフ構築を共有)
python -m wu run detect --set detect.resolutions=0.5,1.0,2.0
#    データを新しくするときは、前回の生成物の分け方から始める(約 1 分半)。白紙から始めると
#    毎回違う分かれ方になり、良くない分かれ方に落ちることもある(→ LOCAL_SETUP.md §6)
python -m wu --base data/next run detect --set detect.start=data

# 3) 2 段階分割(本流): 一括 Leiden はモジュラリティ解像度限界(√2m ≈ 1.5万ノード未満を
#    分解不能)とハブ支配により「数十個のマクロコミュニティ + 孤立ノード」になる。
#    → subdivide(マクロコミュニティ内の誘導部分グラフで Leiden を再帰実行)で
#      銀河サイズ(数百〜1万ノード)まで分割する。
python -m wu run subdivide   # 既定: tag=res1 → out_tag=res1_sub、max_galaxy=10000

# 4) 指標(チャンク方式、~3-6分)→ 5) L2 銀河団クラスタリング(~1分)→ 6) エクスポート
python -m wu run metrics cluster export --galaxy-tag res1_sub
# (一括分割のまま評価したい場合: --galaxy-tag res1)

# レイアウト用グラフ(次数予算剪定)の構築と交差評価
python -m wu run prune   # 既定 budget=40 mode=smart。~53% 辺保持、RAM ~4-5GB
#   既存の分割を剪定グラフ上で評価(分割はそのまま、評価グラフだけ差し替え):
python -m wu run metrics --galaxy-tag res1_sub \
    --set metrics.edges_name=edges_pruned_smart40.bin --set metrics.label=res1_sub_B40
#   剪定グラフで分割そのものを作り直す場合:
python -m wu run detect --set detect.edges_name=edges_pruned_smart40.bin \
    --set detect.suffix=_B40 --set detect.force=true
python -m wu run subdivide --set subdivide.tag=res1_B40 \
    --set subdivide.out_tag=res1_B40_sub --set subdivide.edges_name=edges_pruned_smart40.bin
python -m wu run metrics --set metrics.tag=res1_B40_sub \
    --set metrics.edges_name=edges_pruned_smart40.bin
python -m wu run cluster --set cluster.tag=res1_B40_sub
```

出力は `data/community/full/`:
`membership_<tag>.npy`(ノード→コミュニティ、compact idx 順)/ `detect_meta.json` /
`subdivide_meta_<tag>.json`(マクロコミュニティ別の分割診断)/
`metrics_<tag>.json`(全体指標)/ `per_community_<tag>.parquet`(コミュニティ別指標+代表記事)/
`top_pairs_<tag>.json`(コミュニティ間エッジ top50)/ `pairs_<tag>.npz` /
`clusters_comm_<tag>.npy`・`clusters_node_<tag>.npy`・`clusters_meta_<tag>.json`(L2=銀河団)/
`membership_<tag>.parquet`(page_id+title+comm+cluster の結合表)。
tag は `res<R>`(マクロ一括)または `res<R>_sub`(2 段階=銀河)。

期待値の目安: 無向一意エッジ 108.2M(相互リンク率 ~24%)、res=1.0 一括で実効マクロ ~63 +
孤立シングルトン ~436、subdivide 後に銀河 ~1,535(中央値 ~279)。`cluster` の出力がそのまま
**Universe → Galaxy Cluster(L2) → Galaxy(L1) → Article** の表示階層になる。
実測値の正典は results/SUMMARY.md。

## 本文リンクグラフ(テンプレート由来リンクの除去)

pagelinks 表はトランスクルード(ナビボックス等)由来リンクを含む(平均次数 94 の主因)。
記事自身の wikitext 内の [[リンク]] のみから「真の記事グラフ」を構築する:

```bash
python -m wu run download --set download.files=articles   # 約 4.9GB(resume 対応)
python -m wu run body_edges                        # 約 1 分半(CPU 数だけ並列)
#   派生実験: --set body_edges.strip_refs=true(引用内リンクも除去)

python -m wu run dedup --set dedup.edges_in=edges_body_directed.bin \
    --set dedup.out_name=edges_body_undirected.bin --set dedup.meta_name=dedup_body_meta.json
python -m wu run detect --set detect.edges_name=edges_body_undirected.bin \
    --set detect.suffix=_body --set detect.force=true
python -m wu run subdivide --set subdivide.tag=res1_body \
    --set subdivide.out_tag=res1_body_sub --set subdivide.edges_name=edges_body_undirected.bin
python -m wu run metrics cluster export --galaxy-tag res1_body_sub \
    --set metrics.edges_name=edges_body_undirected.bin

# pagelinks 次数 vs 本文次数の対比較(テンプレート膨張率の定量)
python -m wu.experiments.compare_body_vs_pagelinks --base data
#   部分 XML で検証した場合は --max-pid 114794 を付ける
```

結果(要約): 本文グラフはエッジ -42%・平均次数 46.9 だが、**銀河の out_ratio はむしろ悪化
(0.738→0.850)** — navbox は「銀河間高速道路」であると同時に「銀河内セメント」でもあった。
構造決定には生グラフ(pagelinks)を正史とし、本文グラフは意味的接続の描画・間引き判断に使う
(詳細と数値は results/SUMMARY.md §6)。

## カテゴリ整合性(銀河は主題と一致しているか)

リンク由来のコミュニティ(銀河)がカテゴリ=主題とどれだけ一致するかを定量する。
純度(top1_share)が高いほど「銀河の名前」をカテゴリから自動付与できる。

```bash
python -m wu run download --set download.files=categorylinks   # 約 180MB
python -m wu run categories                        # ~1-2分
#   → graph/categories.parquet + graph/article_categories.bin

python -m wu run purity --galaxy-tag res1_sub        # 生グラフ銀河の純度
python -m wu run purity --galaxy-tag res1_body_sub   # 本文グラフ銀河の純度
#   → community/full/purity_<tag>.parquet / purity_<tag>.json + コンソール表
#   --set purity.max_cat_freq=20000(既定)でメタカテゴリ(すべてのスタブ記事/存命人物/
#       ウィキデータ座標 等)を命名から除外し、tf-idf で name 列を生成(purity v2)
```

結果(要約): nameable_share ノード 37.8% / 実効コミュニティ 63.8%。年代・元号・学術識別子
などの「媒介銀河」は純度が低く out_ratio 0.92–0.97 = 銀河間物質(詳細は results/SUMMARY.md §7)。

## 銀河カタログ(data/final/ = レイアウト・ビューアのデータ契約)

既存成果物(membership/pairs/per_community/purity)から、表示とレイアウトが使う
台帳を一括生成する:

```bash
python -m wu run catalog --galaxy-tag res1_sub --macro-tag res1
#   → data/final/galaxies.parquet        銀河台帳(macro_id, n_articles, e_in/out, out_ratio,
#                                         is_dust, name(カテゴリ名。スタブ等の保守サフィックスは
#                                         語幹正規化 → results/SUMMARY.md §7.1), rep_titles,
#                                         top_neighbors, n_neighbors, cluster_l2)
#   → data/final/macros.parquet          マクロ台帳(実効 63 行 + 統計 + top_galaxies)
#   → data/final/galaxy_pairs_topK.parquet  中景用バンドル(重み top-K)
#   → data/final/macro_pairs.parquet     遠景用「数本」(マクロ間集約重み)
#   → data/final/catalog_meta.json       件数・包含チェック(containment_violations)
#   銀河台帳の name はキュレーション済み: メタカテゴリのブラックリスト除外 →
#   tf-idf カテゴリ名(share>=0.15)→ 代表記事フォールバック。display_class 列で
#   galaxy / medium(年代・元号・汎用ハブ等の媒介銀河)/ dust(孤立)を分類
```

## グローバルレイアウト(宇宙の空間配置)

銀河カタログから階層レイアウトを生成する(上位コミュニティ配置 → 下位配置 → 座標合成):

```bash
python -m wu run layout_global --run <RUN>   # pack=0.6 / seed=42 は既定値
#   <RUN> = data/layout/<run>/ の名前(規約 <YYYYMMDD>_<slug>。省略時は
#   configs/publish.json の正典 run)。run の採用手順は LOCAL_SETUP.md §6
#   正準 = 完全 3D(既定のまま): マクロ 3D 球パッキング + 銀河の 3D 球緩和/クランプ。
#   焼き込みレンズは無い — 地図/hybrid ビューは視聴時の z 圧縮(ビューアのスライダー)で
#   行う。実験腕: --set layout_global.macro_dim=2 / macro_z_squash=<1 /
#   macro_w_power>1。r_spacing 既定 1.5(銀河半径フロア r>=1.5*n^(1/3)、小銀河の記事詰まり防止)
#   → data/layout/<run>/galaxy_positions.parquet  (galaxy_id, macro_id, x,y,z, radius, display_class)
#   → data/layout/<run>/macro_positions.parquet   (マクロの中心と半径)
#   → data/layout/<run>/layout_meta.json / preview.png / preview_*.html
```

アルゴリズム(階層レイアウト、**正準方針 = 完全 3D**):
①マクロ配置(既定 `macro_mode=affinity`)= **縁の深い分野ほど表面どうしが近い**配置。
生のリンク数は規模にほぼ比例し、そのまま引力に使うと全銀河団が最大の銀河団へ引かれて
「近い = 関係が深い」が成り立たない。そこで実リンク数を規模からの期待値で割った親和度に直し、
その順位から決めた目標距離を応力最小化で解く(`wu/layout/macro_affinity.py`)。続けて球分離緩和
(重なり ≤2%)。`macro_mode=fr` は従来の重み付き FR(比較腕)で、`macro_dim` / `macro_z_squash` /
`macro_w_power` はこの腕だけに効く。
②マクロ内で銀河を配置: **マクロ内ペアを持つ(連結な)銀河**は重み付き FR(3D)、
**マクロ内ペアを1本も持たない銀河**(top-K リンクが全てマクロ外 = 外向きの銀河)は
リンク先の重み付き重心へ配置し(他マクロの隣接 = そのマクロ方向に向けた**決定的な
円錐内の散布**: 半開角 ≤ 0.75 rad・径深 0.35–0.95·(R_M−r)。銀河ごと・隣接マクロごと
にシードされ並列/resume でもビット再現する。同一の優勢隣接を共有する銀河が境界の
単一点に重なって平坦なキャップに潰れるのを防ぐ)、ペア自体が無い場合はフィボナッチ球
スロットへ。その後、3D 球緩和 + 3D 放射クランプ(|中心|+r ≤ R_M、**全マクロへ無条件
適用** — 体積キャップ r ≤ 0.9·R_M と合わせて `galaxy_spill_count` = 0 を構造保証する)
でマクロ球に収める(完全一致点は決定的方向で分離される)。半径はマクロ R_M ∝ √記事数、
銀河 r_g = max(pack·R_M·√(n_g/n_M), r_spacing·n_g^(1/3))、体積キャップ (Σr³)^(1/3) ≤ 0.9·R_M。
③**媒介銀河(display_class=medium)も同じ重心規則(円錐内散布を含む)**で配置し
(「銀河間物質」が橋渡しの相手に面した位置に来る = 特別描画方針の座標側裏付け)、
通常銀河からの押し出し緩和で重なりを解く。
④dust は遠方シェル(フィボナッチ球面)。品質は `layout_meta.json` の `quality`:
`macro_native_overlap_frac`(配置次元でのマクロ重なり)、`macro_proj_overlap`
(top/side/ランダム視点射影の重なり率 = 「地図らしさ」の視点依存性)、
`galaxy_spill_frac`/`galaxy_spill_count`(3D 包含: 銀河球がマクロ球に収まっているか。
クランプの無条件適用 + 体積キャップにより構造的に常に 0 — 非ゼロは実装バグ)、
`macro_affinity_recall_top5`(親和度上位 5 の相手が実際に近い 5 個に入る割合 = マクロ配置の主指標)、
`galaxy_spill_ids`(spill した銀河 gid の上位 20・超過順 = 監査を待たずに毎 run「誰が」見える)、
`galaxy_overlap_frac`(マクロ内の銀河球の重なり = 緩和品質、体積重み)、
`galaxy_flat_mean`/`galaxy_flat_p90`(マクロ毎の銀河点群の PCA 異方性: ≈1=円盤状。
円盤化の客観指標。**成員 8 個以上のマクロのみ**がドメイン — それ以下は等方的な配置でも
高く測られる固有値比の小nバイアスがあるため(等方 null: n=4 で mean ≈0.96)。小マクロは
`python -m wu run audit_layout` の同成員数等方ベースライン対比(`*` = 真の円盤候補)で判定する)、`macro_adj_recall_top5`・`macro_adj_spearman`
(マクロ配置の意味的近接の保持度: リンク強さ上位の隣接が空間的にも近いか /
重みと空間距離の順位相関、負=強いリンクほど近い)。比較実行は `--run <name>` で
別ディレクトリへ。preview.png(4 パネル: xy/xz/yz/深度カラー)+ **preview_macro*.html**
(three.js・OrbitControls・z-compress スライダー、データ埋め込み)。1,971 銀河 + 63 マクロなら ~2 秒。
spill の文脈と平坦度の要因の監査は `python -m wu run audit_layout`(読み取り専用・再計算なし):
超過順の spill 一覧(r/Rm・マクロ規模・銀河名などの文脈列付き)、マクロ毎の平坦度 +
重心配置率(medium + 孤立銀河の成員比)+ **同成員数の等方ベースライン対比**
(固定シード。flat > null p90 のマクロは「真の円盤候補」として `*` 表示)、
平坦度と重心配置率の相関(「円盤化は重心配置銀河が
リンク先方向の境界付近に集中するため」という仮説の定量検証)。`layout_meta.json` の
数値と突合し、不一致は警告する(平坦度の突合ドメインは meta 記録値に追従、旧 run は旧ドメイン)。

## 銀河内部ローカルレイアウト(記事座標)

銀河ごとに**完全に独立したジョブ**(境界を跨ぐ依存がないためバッチ分割・並列・resume が可能)。
共有事前計算: **run 非依存の重計算を tag 毎に1回だけ事前計算**して全 run・全ジョブで
mmap 共有する(`data/graph/local_prep/<tag>/`: 銀河ごとの内部エッジ、記事ごとの
**リンクの多い隣接銀河の上位 2 つ**とエッジ数、外部・内部次数 = 中間生成物・削除自由・`--prep` で再構築)。
run 依存のアンカー方向だけは、実行ごとに上位 2 つの隣接銀河と銀河の中心から作る。
**座標はジョブ割当・並列度に依存しない**(銀河毎の数式と seed は不変。回帰テストで
逐次分割と LPT 並列のビット一致を保証)。

```bash
python -m wu run layout_local --run <RUN>   # 推奨: 全銀河を並列
#   前提: 同名 run の galaxy_positions.parquet が存在すること(先の layout_global で
#   生成。無い場合はどちらの経路も再実行コマンドを示して即終了 = fail-fast)。
#   **新しい run 名を使う際は必ず layout_global を先に実行する**
#   腕パラメータ(--set layout_local.fr_mode=flat / ml_threshold / ml_niter)は全ジョブへ
#   パススルーされる。jobs 既定 = CPU 数。prep を1回実行してから LPT(コスト ~ n^0.7 実測)で
#   銀河をジョブへビンパッキング(ストラグラ解消)、終了後 --merge-only で走査なしマージ。
#   ジョブ割当は <run>/parallel_jobs/job_*.gids.txt(キャッシュ)、実測テレメトリは
#   <run>/parallel_meta.json → layout_local_meta.json の parallel に畳み込み
#   進捗: 並列実行中は 10 秒毎に集約行([parallel] progress done/total %・elapsed・eta)
#   を表示。ジョブ毎の stdout は <run>/parallel_jobs/job_*.log、銀河毎の所要時間は
#   job_*.meta.json から parallel_meta.json の per_galaxy_secs へ集約される
python -m wu.layout.layout_local --base data --run <RUN> --galaxies all   # 逐次(単一プロセス)
# バッチ分割例: --galaxies 0-499 / --galaxies 500-1499 (resume 対応、checkpoint 記録)
#   --prep = 事前計算のみ / --merge-only = シャードからマージのみ(走査なし)
#   → data/layout/<run>/article_shards/gal_XXXXXX.npy (銀河毎・マージ後は削除可)
#   → 全銀河完了時に自動マージ: article_positions.parquet (page_id, galaxy_id, x,y,z)
#   → layout_local_meta.json (銀河毎所要時間 p50/p95 = バッチ外挿の根拠)
```

力モデル: 内部エッジ = FR(3D)の形状 + **アンカーバネ**(銀河間リンクが多い記事ほど、
リンク先銀河方向のボール境界面へ)+ 弾性 prior
(FR 形状の保持)+ ボール内クランプ。銀河中心・半径は対象 run(--run、既定は正典 run)の
galaxy_positions 由来。「銀河 = アンカー制約付きレイアウト単位」(results/SUMMARY.md §9 の
確定条件)の実装そのもの。

内部 FR は `wu/layout/force.py` が計算する。力の式と温度の下げ方は igraph の 3D 版と同じで、
反発は近い記事どうしだけを 1 組ずつ、遠くは約 32 記事ずつの組の重心で計算する(力の誤差は約 2〜5%)。
**マルチレベル初期化**: n ≥ `ml_threshold`(既定 2000)の銀河は Louvain 縮約 → クラスタ図の
重み付き FR → 成員座標へ展開+決定的 jitter を初期座標とし、`ml_niter`(既定 60)回で整える。
閾値未満(とクラスタが 1 つ)の銀河は、乱数の初期座標から 200 回反復する
(`--set layout_local.fr_mode=flat` で全銀河をこちらにする = 比較腕)。
アンカーバネは **セクタアンカー**: 記事毎にクロスリンクが最も多い**優勢隣接銀河**
を方向に採用(2位が1位の半重量以上なら2方向をブレンド)、バネの強さは**確信度**
=blend した隣接への重量シェアに比例(リンクが分散した記事は内部に留まる)。
「全クロスリンクの単位ベクトル総和」方式は逆向きリンクの相殺問題のため
`--set layout_local.anchor_mode=sum` の比較腕として保持。半径方向は **rank 成層**: 外部次数の
銀河内ランク分位 q_ext に対し target = R*(0.35+0.65*q_ext)(スケールフリー、
/20 固定飽和の置き換え)+ 内部次数 q_int>0.9 かつ低外部のハブは tgt_r×0.6 で**コア**へ。
FR 正規化は **ロバスト**: 重心引き算 + scale=p98 + 外れ値の球面クランプ
(素の max-norm は孤立記事1点にスケールを支配される = `--set layout_local.fr_norm=max` 比較腕)。
品質は run 毎に `fr_quality` へ自動記録(単一プロセス= `layout_local_meta.json`、
並列= ジョブ別集計を `parallel_meta.json` 経由で畳み込み): `adj_recall_mean`
(サンプル記事のグラフ近傍が空間近傍に再現される率)/ `edge_len_cv`(バネ長の分散)/
`radial_p50_mean`(記事距離/R の中央値 = 正規化の充填度、p98 で ~0.6–0.9 期待)/
`n_ml_applied`(マルチレベル適用銀河数)/ `n_eval`(評価銀河数)。

## データ出版とビューア

座標 run を公開面(`data/atlas/`)へ出版し、ビューアを起動する:

```bash
python -m wu run body_edges   # 初回のみ(本文リンク。無くても動くが質が落ちる)
python -m wu run publish      # 約 15 秒。--run 既定 = 正典 run(configs/publish.json)
cd viewer && npm install && npm run build && cd ..
python -m wu serve                        # http://127.0.0.1:8000/
```

ビューアを開発するときは `python -m wu serve` を起動したまま、`viewer/` で `npm run dev`
(http://localhost:5173 。`/atlas` と `/api` は :8000 へ転送される。別のポートなら環境変数
`WU_SERVER` で指す)。

銀河団の名前と分野は `configs/macros.json` が決める。分割をやり直すと銀河団の番号は変わるため、
番号ではなく目印の記事で結びつける(目印は元の銀河団の大きさで重みを付けて数える)。新しく現れて名前の無い銀河団は `publish` のログに出るので、
このファイルへ足す。その分割だけの名前は `data/final/macro_label_overrides.json`(任意)が優先される
(テンプレ: `python -m wu run audit_names --set audit_names.dump_macro_labels=true`)。

### できること

- **眺める**: 記事 1 つが星 1 つ。約 153 万の星を常に全部描く。色は 11 の分野、明るさは
  被リンク数。左下の分野で絞り込める。近づくほど、銀河・記事の名前が現れる。
- **さがす**(`/` キー): 全記事が対象。リダイレクト(別名)、ひらがな・カタカナ、全角・半角を
  区別しない。
- **星座**: 記事を開くと、関連の深い 14 記事が周りに集まる。並ぶ理由(互いに言及・共通の話題)も出る。
  星を押して渡り歩ける。訪れた記事は「足あと」として残る。
  星のない場所を押すと、視点はそのままで選択だけが外れる。
- **航路**: 2 つの記事を、本文リンクだけでつなぐ道を飛んでたどる。両端は欄に書いても、星を押しても
  決められる。道は「最短」「別の道」「話題をつたう道」「有名な記事を通らない道」から選べる。
  駅と駅の間には、前の記事のどの文に次の記事が出てくるか(なぜ繋がるのか)を示す。
  `←` `→` で駅を移る。途中の記事で降りて、あとで戻ることもできる。
- 左上の「星図」「航路」で、眺める・さがすと、つなぐを行き来する。
- 記事と航路は URL で共有できる。`Esc` で一段引き、ブラウザの「戻る」も効く。
- 記事の要約・画像と、航路の「なぜ繋がるのか」の文は、見るときに ja.wikipedia.org から
  取得する(外部通信はこれだけ。取得できなくても他の機能は動く)。航路はダンプから引くため、
  その後に本文が書き換えられていると、文が見つからないことがある。

### 公開面の契約(`wu/atlas/build.py` と `viewer/src/data/atlas.ts` で固定)

- **星番号**: 銀河順、銀河内は被リンクの多い順。索引・API・ビューアはすべてこの番号を使う。
  出版のたびに変わりうるので、URL にはタイトルを使う。
- `universe.json`: 分野・銀河団・銀河の台帳。`stars.bin`: 全記事の位置(銀河中心からの相対、
  int16×3)と明るさ(u8)。計約 11MB で、ブラウザが読むのはこの 2 つだけ。
- `index/`: リンクの CSR・タイトル・別名ハッシュ(約 720MB)。サーバが mmap し、配信はしない。
- API(`/api/`): `search` / `article` / `brief` / `lookup` / `titles` / `routes` / `picks`。

### 静的サイト版(計算するサーバが要らない公開物)

検索・関連記事・航路をすべてブラウザの中で計算する版を、ファイルの集まりとして書き出せる。
機能は同じで、リンクは 1 本も間引かない(航路では、最短のほかの道は頼まれてから探す)。

```bash
cd viewer && npm run build:site && cd ..  # 静的サイト版の画面(viewer/dist-site)
python -m wu run site                     # data/site/ を生成(日本語版全体で約 8 分、613 MB)
python -m wu serve --site                 # 公開先と同じ条件で確かめる
```

`data/site/` の中身を、ファイルの一部だけの要求(Range)に応える場所へそのまま置けば動く
(GitHub Pages で応えることを確認済み。応えない場所では、1 ファイル 8 MB 以下の単位で
丸ごと読む)。置く場所の URL の深さは問わない。画面だけを直したときは、同じ 2 つの
コマンドで差し替わる(データは公開面が変わらない限り作り直さない)。

全部は読まず、要る所だけを読んで、サーバと同じ答えを出す。リンクは固定長(512 バイト)の
ブロック、名前などは圧縮した小片(約 3 KB 以下)の単位で読む:

- **最短・別の道**(`viewer/src/data/site/route.ts`): 両端から広げた 2 つの波面を結ぶリンクを、
  重みの軽い記事から読む。残りをどう組み合わせても今の道に勝てないと分かったら止める。
  両端に選ばれやすい約 5,600 記事は、2 歩で行ける記事の表(`two` の棚。計約 166 MB)を
  書き出しのときに作っておき、つながる所だけを確かめる。3 歩の航路の要求は、これで中央値
  約 220 回から約 20 回に減る。対象の広さは `wu/atlas/site.py` の `TWO_IN` で変えられる。
  最短の道だけをすぐに引く。別の道はさらに 100 回前後の読み取りが要るので、画面で頼まれてから探し、
  見つかるたびに加える。
- **話題をつたう道**: これも両端から広げる。向かいの波の先端まで最低どれだけかかるかを見積もって、
  見込みのある記事から少しずつ読み、今の道に勝てる記事が無くなったら止める。画面で頼まれてから探す。
- **検索**(`names.ts`): 前方一致は名前順の表、途中の一致は有名な順の表と 2 文字の組の索引で
  探し、上位が確定したら止める。
- **関連記事**(`library.ts`): 14 件の点数・つながり・理由まで書き出しのときに解いておき
  (`wu/atlas/kin.py`。numba で全記事をまとめて解く)、そのまま見せる。記事を開くのに読むのは、
  その記事のリンクと関連記事の行、次に題名の 2 往復だけ。
- **ジャンプ**(`src/state/voyage.ts`): 行き先の番号が分かった時点で飛び立ち、中身(関連記事・道)は
  飛んでいる間に届いた順に足す。宇宙が見えて手が空いたら、最初のジャンプで要る目次(約 0.3 MB)を
  読んでおき、「どこかへ」と「おまかせの航路」は次の行き先を 1 つだけ用意する。
- **入力からの先読み**(`src/ui/Finder.tsx` の `onAim`): 入力欄に触れたら検索の目次(約 0.4 MB)を読み、
  候補を 0.15 秒選んだままなら、その記事の中身か、もう片端との航路を先に読み始める。別の候補へ
  移ったら、前の航路はやめる。ジャンプの先読みと同じく、通信を控える設定ではしない。
- **部分取得はブラウザのキャッシュを通さない**(`net.ts`): Chrome は同じファイルへの部分取得を
  キャッシュの順番待ちで 1 件ずつしか送らず、往復の遅延が要求の数だけ積み重なる。読んだ小片は
  `shelf.ts` が覚えている。
- **星**(`seats.ts`): 位置は送らず、銀河ごとの小さな濃淡の表(計約 0.1 MB)と番号から「席」の
  位置を計算する。最初に席を送るのは明るい 65,536 個だけで、ほかの星は同じ銀河の空いた席に
  仮に座らせる(席の集まりは同じなので、眺めは変わらない)。どの記事がどの席かは、星を
  見分けられるほど近づいた銀河の分だけを、大きく見える順に少しずつ後から読む
  (`space/engine.ts` の `SEATED`)。
  席の式は `wu/atlas/seats.py` とブラウザ側にあるので、変えるときは両方を直す。
- **おまかせの航路**(`library.ts` の `trip`): 4,096 組を、別の道・話題をつたう道まで書き出しの
  ときに解いて配る(`trips`。計約 1.7 MB、16 組ずつ約 6.5 KB)。押してから探さない。
  最短の道には、つながりの一文も付ける(`wu/atlas/quotes.py` がダンプの本文から抜き出す。
  `data/dump/` に本文が無ければ付けずに進む)。
- **つながりの一文**(`src/data/reason.ts`): 付いていない区間は、Wikipedia の本文から探す
  (本文に無ければ脚注から探し、「脚注」と示す)。1 記事で 0.1〜0.4 MB あるので、上の区間から 1 つずつ裏で読み、旅でもうすぐ通る区間を先にする。
  航路を離れたらやめる。通信を控える設定では、触れられた区間だけを読む。
- **名札**(`src/space/titles.ts`): 銀河の題名は有名な順に 100 件から読み、近づくほど続きを足す。
- **待っている印**: 上の光は、行き先か道が 0.4 秒待っても出せないときだけ出す。裏の読み込みは、
  後から届くものの置き場所だけが示す。

GitHub Pages への公開は、手動で動かす `.github/workflows/publish.yml` で行う(手順は
LOCAL_SETUP.md §6)。ほかの場所へ置くときは、画面のビルドのときに環境変数 `SITE_URL`
(末尾は `/`)を渡すと、共有したときの画像(`viewer/public/share.jpg`)とページの URL が
見出しに入る。
出典とライセンスの表示は、画面の「このサイトについて」(`viewer/src/ui/About.tsx`)と、データと
一緒に配る `viewer/public/license.txt` にある(変えるときは両方を直す)。使用している
ソフトウェアの著作権表示 `third-party.txt` は、ビルドのときに作る。

「どこかへ」などの行き先は、書き出しのときに選んだ候補(2,048 件)から出す。
サーバの答えとの照合は `node viewer/tests/site.check.ts <data/site> <answers.json>`
(`tests/test_site.py` が小さな宇宙で実行する)。航路の式は `wu/atlas/query.py` とブラウザ側に、
関連記事の式は `query.py` と `kin.py` にあるので、変えるときは両方を直す。

### 設計の骨格

- **間引かずに全部の星を描く**(`src/space/stars.ts`)。遠近で表現を切り替えず、1px 未満の星は
  大きさの代わりに明るさを落とす。画面に掛からない銀河だけは、頂点の計算ごと省く。渦巻は絵ではなく、記事の座標そのもの
  (形は `wu/atlas/shape.py`、記事を置く席は `seats.py`)。
- **白飛びさせない**(`src/space/glow.ts`): 光を足し合わせてから、天体写真と同じ asinh 曲線を
  明るさにだけ掛ける。密集した場所も分野の色のまま見える。
- **線は普段描かない**。選んだ記事の実リンクと、星座・航路だけを描く。
- 年・日付・一覧・識別子の記事は「交差点」として、関連記事・航路・代表記事から外す
  (検索と閲覧はできる)。
- **動いていないときは描かない**(`src/space/engine.ts`): 飛行・操作・濃さの変化の間は毎コマ、
  静止中は瞬きのために毎秒 8 回だけ描く。航路の上を流れる光は、星を描き直さずに線だけを
  毎コマ描く。「動きを減らす」設定では、止まれば描かない。
- **動いている題名は画像で描く**(`src/space/labels.ts`): 縁取りのある文字を毎コマ違う大きさで
  描くと、飛行中のコマ落ちの主因になる。一度だけ描いた画像を伸縮し、止まったら文字に戻す。
- **初めて使う描き方は、導入の間に試しておく**(`src/ui/rehearse.ts` と `engine.ts` の `rehearse`):
  角丸・文字の影・線などを初めて描くときは GPU 側の準備で数コマ止まる。旅が始まってからではなく、
  題名の画面のうちに、見えない濃さで 1 度だけ描く。
- 重い環境では、解像度 → 暗い星の数の順に自動で落とす。間を空けたコマでは速さを測れないので、
  起動直後は約 1 秒続けて描いて見きわめる。
- WebGL2 を直接使う(`src/space/gl.ts`)。要るのは 5 つのシェーダと行列の計算だけなので、
  3D のライブラリは入れない。

構成: `src/data/`(公開面・API・要約の取得)/ `src/space/`(描画エンジン。React 非依存)/
`src/state/`(状態と操作)/ `src/ui/`(検索・案内・凡例)。コメントは日本語・である調、型 import は
`import type`、ディレクトリ跨ぎは `@/` エイリアス。検証は `npm run lint`、`npm run test:unit`
(Node.js 22.18 以降)、`npm run build`。

## 指標定義(評価レポート共通)

コミュニティ c について(エッジは対象範囲内部の無向一意リンク):

```
N_c       : ノード数
E_in_c    : 内部エッジ数
E_out_c   : c と他コミュニティを跨ぐエッジ数(c 側からカウント)
out_ratio_c = E_out_c / (E_in_c + E_out_c)
conductance_c = E_out_c / (2·E_in_c + E_out_c)   (= cut/vol)
avg_degree_c  = 2·E_in_c / N_c
boundary_nodes_c      : コミュニティ間エッジを 1 本以上持つノード数
boundary_node_ratio_c : boundary_nodes_c / N_c
E_ext_out_c / E_ext_in_c : 対象範囲「外」への/外からの有向リンク数(リーク、別建て報告)
```

全体: コミュニティ数、最大シェア、top5 シア、cross_edge_fraction(=コミュニティ間エッジ/内部エッジ)、
out_ratio・conductance・サイズの分布、コミュニティ間エッジ top20 ペア、L2 階層(コミュニティ間
重み付きグラフへさらに Leiden)の同一指標。

## スケーリングメモ(実測に基づく)

| 規模 | エンジン | RAM 実測 | 備考 |
|---|---|---|---|
| 30k / 1.2M エッジ | igraph native | ~350MB | 1GB 環境でフルパイプライン可 |
| 100k / 5.1M エッジ | igraph native | **523MB** | leidenalg は >912MB で OOM |
| 1.45M / 142M エッジ(全グラフ) | igraph native | **~10GB**(58B/edge) | 32GB マシンで実行実績あり(RSS 7–9GB) |

フルグラフの本流は 2 段階分割: ① 一括 Leiden でマクロ(~63)② subdivide でマクロ内を
再帰分割して銀河(~1,535)③ 各銀河を独立バッチでローカルレイアウト。境界情報は
「隣接コミュニティ ID + 集約重み + アンカー座標」のみを渡す(銀河間リンク全量は渡さない)。

## ライセンス

- プログラム: [MIT License](LICENSE)
- 生成データ(公開面と静的サイトのデータ): ウィキペディア日本語版のダンプを加工したもので、
  原文と同じ [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.ja)。
  出典と加えた変更は [viewer/public/license.txt](viewer/public/license.txt)。
- 非公式のもので、ウィキメディア財団とは関係ない。

## コミット規約

```text
<type>: <変更内容の簡潔な要約>
```

- `feat:` ユーザー向けの新機能・機能追加 / `fix:` 不具合・誤動作・既存仕様の問題の修正 /
  `refactor:` 挙動を基本的に変えず構造・責務・可読性・保守性を改善 /
  `perf:` 処理速度・計算量・メモリ使用量の改善 /
  `chore:` バージョン・設定・構成などの保守作業 / `docs:` README などのドキュメント更新
- `type` は**コミット全体の主目的**で決定する(副次的な効果では変更しない)。
- 変更内容は**主要な変更・成果を一文で要約**し、細かな実装変更は列挙しない。
- 関連する変更はまとめ、**「何を」「どのように変更したか」**が分かる程度に具体的にする。
- 必要に応じてコンポーネント名・関数名・技術用語を使用する。
- **開発過程由来の符丁(内部のバッチ名・方針番号・事象番号など、リポジトリ単体で
  読めない語)はコミットコメントに入れない**。変更内容そのものを読み手だけで
  理解できる語で書く(ユーザー方針)。
- 簡潔・客観的な日本語とし、既存のコミット履歴と同程度の粒度・文体を維持する。

## 既知の注意点

- pagelinks は**テンプレート展開後**のリンクを含む(平均次数 94 の主因)。本文リンクのみの
  グラフは `body-edges`(記事本文の XML)で構築可能(上掲セクション)。両者の使い分けが
  確定条件(results/SUMMARY.md §9)。
- 赤リンク 15.2M は保存層で破棄(ダンプに実体がないため)。将来「赤リンク=未誕生の星」として復元するなら linktarget 表(7M ns0 タイトル)から可能。
- BFS サブセットの out-link 方向のみ(バックリンク BFS は未実装)。
- `idwin`(ID 窓)サブセットは構造評価に使用禁止(リーク 95%、対照実験用)。
