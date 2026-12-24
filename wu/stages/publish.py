# wu/stages/publish.py - 出版ステージ(ビューア公開面 = アトラスの生成)
#
# 責務:
# - 座標 run + カタログ + 記事間リンク → data/atlas/ の生成。
#   配信は python -m wu serve(URL 契約は run 名と無縁に固定)。
# - site: data/atlas/ → data/site/(計算するサーバが要らない静的サイト)の生成。
#
# 注意:
# - run/galaxy_tag の既定 None = 共有パラメータへフォールバック
#   (正典 run からの出版 = 採用切替は設定/共有パラメータ側で行う)。
# - links=auto は本文リンク(body_edges)があればそれを使い、無ければ
#   pagelinks で代替する。本文リンクの生成: python -m wu run body_edges

from __future__ import annotations

from argparse import Namespace

from ..atlas import build, site
from ..pipeline.stage import Param, stage


@stage(
    name="publish",
    title="ビューア公開面の生成(atlas/ への出版: 台帳 + 全記事の星 + 検索・リンク索引)",
    group="canonical",
    params=(
        Param("run", str, None, "出版元の座標 run(既定: 共有 run = 正典)"),
        Param("galaxy_tag", str, None, "銀河タグ(既定: 共有の galaxy_tag)"),
        Param("links", str, "auto",
              "記事間リンクの出所(auto=本文リンク優先 / body / pagelinks)",
              choices=("auto", "body", "pagelinks")),
    ),
    inputs=("layout.article_positions", "layout.galaxy_positions",
            "layout.macro_positions", "final.galaxies", "final.macros",
            "parsed.articles", "parsed.article_ids", "parsed.ns0_hashes",
            "parsed.rd_map", "community.membership", "graph.edges_ns0"),
    outputs=("atlas.universe", "atlas.stars", "atlas.index", "atlas.meta"),
    always_run=True,  # 正典の再出版は日常操作(軽量・冪等)
)
def run_publish(ctx) -> None:
    p = ctx.params
    build.main(Namespace(
        base=str(ctx.dirs.base),
        galaxy_tag=p["galaxy_tag"] or ctx.shared["galaxy_tag"],
        run=p["run"] or ctx.shared["run"], links=p["links"]))


@stage(
    name="site",
    title="静的サイトの生成(site/ への書き出し: サーバ無しで検索・関連・航路が動く)",
    group="optional",
    params=(
        Param("jobs", int, 0, "並列数(0 = CPU に合わせる)"),
        Param("rebuild", bool, False, "公開面が変わっていなくてもデータを作り直す"),
    ),
    inputs=("atlas.universe", "atlas.stars", "atlas.index"),
    outputs=("site.head",),
    always_run=True,  # データは公開面の版が同じなら使い回し、画面だけを置き直す
)
def run_site(ctx) -> None:
    p = ctx.params
    site.main(Namespace(base=str(ctx.dirs.base), jobs=p["jobs"], force=p["rebuild"]))
