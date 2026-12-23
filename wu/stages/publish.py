# wu/stages/publish.py - 出版ステージ(ビューア公開面 = アトラスの生成)
#
# 責務:
# - 座標 run + カタログ + 記事間リンク → data/atlas/ の生成。
#   配信は python -m wu serve(URL 契約は run 名と無縁に固定)。
#
# 注意:
# - run/galaxy_tag の既定 None = 共有パラメータへフォールバック
#   (正典 run からの出版 = 採用切替は設定/共有パラメータ側で行う)。
# - links=auto は本文リンク(body_edges)があればそれを使い、無ければ
#   pagelinks で代替する。本文リンクの生成: python -m wu run body_edges

from __future__ import annotations

from argparse import Namespace

from ..atlas import build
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
