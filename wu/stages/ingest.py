# wu/stages/ingest.py - 取得・前処理ステージ(download / parse / edges /
#                        categories / body_edges)
#
# 責務:
# - Wikipedia ダンプの取得から「解析済み記事表 + 解決済みエッジ」までの前段を
#   ステージとして登録する(実体は wu.dumpio / sqlparse / buildedges / catparse /
#   xmlparse 内の既存関数へ委譲する)。
#
# 注意:
# - download 以外のステージはネットワークを必要としない。
# - body_edges の XML ダンプ(約 5GB)は契約 inputs に含めない(source/xml パラメータ
#   で解決されるため)。無い場合は実行時に案内付きの FileNotFoundError で fail-fast
#   する(SystemExit を上げない = ランナーが failed として台帳に記録できる)。
# - parse の出力は 6 成果物(articles/article_ids/article_hashes/ns0_hashes/
#   rd_map/meta)。skip 判定は宣言 outputs の存在で行うため、途中失敗後は
#   --force で再実行する(edges も、チェックポイントを使わず最初から作り直す)。

from __future__ import annotations

import datetime
import os

from ..dumpio import (FILES, download_all, dump_date, dump_files, read_json,
                      write_json)
from ..pipeline.stage import Param, stage


@stage(
    name="download",
    title="Wikipedia ダンプの取得(resume/並列対応)",
    group="canonical",
    params=(
        Param("files", str, "page,redirect,linktarget,pagelinks,categorylinks,articles",
              "取得するダンプのキー(カンマ区切り。dumpio.JOBS 参照)"),
        Param("date", str, None, "ダンプの日付(YYYYMMDD。省略時は揃っている最新)"),
        Param("mirror", str, None,
              "公式ミラーの URL(jawiki/ まで。本家は 1 接続が遅い。ハッシュは本家の記録で検証)"),
        Param("workers", int, 3, "並列ダウンロード数(配布元の上限は 3)"),
    ),
    inputs=(),
    outputs=("dump.page", "dump.redirect", "dump.linktarget", "dump.pagelinks",
             "dump.categorylinks"),
)
def run_download(ctx) -> None:
    ctx.dirs.ensure(ctx.dirs.dump)
    download_all(ctx.params["files"].split(","), ctx.dirs.dump,
                 workers=ctx.params["workers"], date=ctx.params["date"],
                 mirror=ctx.params["mirror"])


@stage(
    name="parse",
    title="page/linktarget/redirect のストリーミング解析 → parsed/ 一式",
    group="canonical",
    params=(
        Param("dump_date", str, None,
              "ダンプ日付(meta.json に記録。省略時は取得の台帳の日付)"),
    ),
    inputs=("dump.page", "dump.redirect", "dump.linktarget"),
    outputs=("parsed.articles", "parsed.article_ids", "parsed.article_hashes",
             "parsed.ns0_hashes", "parsed.rd_map", "parsed.meta"),
)
def run_parse(ctx) -> None:
    # チャンク逐次解析(チェックポイント無し)。
    from ..sqlparse import (build_linktarget_artifacts, build_page_artifacts,
                            build_redirect_artifacts)
    dirs = ctx.dirs
    dirs.ensure(dirs.parsed)
    build_page_artifacts(dirs.dump_file(FILES["page"]), dirs.parsed, dirs.meta)
    build_linktarget_artifacts(dirs.dump_file(FILES["linktarget"]), dirs.parsed,
                               dirs.meta)
    build_redirect_artifacts(dirs.dump_file(FILES["redirect"]), dirs.parsed,
                             dirs.meta)
    meta = read_json(dirs.meta, {}) or {}
    meta["dump_date"] = (ctx.params.get("dump_date") or dump_date(dirs.dump)
                         or meta.get("dump_date") or "unknown")
    meta["parsed_at"] = datetime.datetime.now().isoformat(timespec="seconds")
    meta.setdefault("files", {})
    for k in ("page", "redirect", "linktarget", "pagelinks"):
        f = dirs.dump_file(FILES[k])
        if os.path.exists(f):
            meta["files"][k] = {"bytes": os.path.getsize(f), "name": FILES[k]}
    meta.setdefault("layout", {
        "policy": "2026-09-25",
        "dirs": {"dump": dirs.dump, "parsed": dirs.parsed,
                 "graph": dirs.graph, "community": dirs.community}})
    write_json(dirs.meta, meta)


@stage(
    name="edges",
    title="pagelinks 全行のストリーム解析 → 解決済み ns0 エッジ(チェックポイント付き)",
    group="canonical",
    params=(
        Param("chunk_bytes", int, 1 << 24, "解析チャンクサイズ(バイト)"),
    ),
    inputs=("dump.pagelinks", "parsed.ns0_hashes"),
    outputs=("graph.edges_ns0",),
)
def run_edges(ctx) -> None:
    from ..buildedges import build_edges
    dirs = ctx.dirs
    dirs.ensure(dirs.graph)
    build_edges(dirs.dump_file(FILES["pagelinks"]), dirs.parsed,
                dirs.edges_bin, dirs.edges_ckpt,
                chunk_bytes=ctx.params["chunk_bytes"], force=ctx.force)


@stage(
    name="categories",
    title="categorylinks → 記事×カテゴリ対(銀河の命名・純度計算の材料)",
    group="canonical",
    params=(),
    inputs=("dump.categorylinks", "dump.linktarget", "parsed.ns0_hashes"),
    outputs=("graph.categories", "graph.article_categories"),
)
def run_categories(ctx) -> None:
    from ..catparse import build_category_artifacts
    dirs = ctx.dirs
    dirs.ensure(dirs.graph)
    build_category_artifacts(dirs.dump_file(FILES["categorylinks"]),
                             dirs.dump_file(FILES["linktarget"]),
                             dirs.parsed, dirs.graph, meta_path=dirs.meta)


@stage(
    name="body_edges",
    title="記事本文(XML)→ 本文 [[リンク]] の解決済みエッジ(テンプレート除去グラフ)",
    group="optional",
    params=(
        Param("source", str, "articles",
              "XML ダンプのキー(articles = 分割版。並列に読める / pages-articles = 1 本もの)",
              choices=("articles", "pages-articles")),
        Param("xml", str, None, "XML ファイルの明示パス(カンマ区切り。source より優先)"),
        Param("out_name", str, "edges_body_directed.bin", "出力ファイル名"),
        Param("jobs", int, 0, "並列数(0 = CPU に合わせる)"),
        Param("strip_refs", bool, False, "引用(<ref>)内のリンクも除去する"),
    ),
    inputs=("parsed.ns0_hashes",),
    outputs=("graph.edges_body",),
)
def run_body_edges(ctx) -> None:
    from ..xmlparse import build_body_edges
    dirs, p = ctx.dirs, ctx.params
    dirs.ensure(dirs.graph)
    xml = p["xml"].split(",") if p.get("xml") else dump_files(dirs.dump, p["source"])
    missing = [x for x in xml if not os.path.exists(x)]
    if missing or not xml:
        # SystemExit ではなく例外にする(ランナーが failed として記録・案内できる)
        raise FileNotFoundError(
            f"XML ダンプがありません: {missing or p['source']}\n"
            f"  取得: python -m wu run download --set download.files={p['source']}")
    build_body_edges(xml, dirs.parsed, os.path.join(str(dirs.graph), p["out_name"]),
                     os.path.join(str(dirs.graph), "body_meta.json"),
                     strip_refs=p["strip_refs"], jobs=p["jobs"])
