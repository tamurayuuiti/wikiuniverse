"""categorylinks の解析 -> 記事->カテゴリの所属配列。

スキーマ(2026 ダンプ):
  categorylinks(cl_from, cl_sortkey, cl_timestamp, cl_sortkey_prefix,
                cl_type enum('page','subcat','file'), cl_collation_id, cl_target_id)
  cl_target_id -> linktarget(lt_id, lt_namespace=14, lt_title)

出力(graph/):
  categories.parquet      cat_id(int32), lt_id(int64), title(str)
  article_categories.bin  int32 ペア (article_compact_idx, cat_id)、idx 順ソート
  catlinks_meta.json      カウンタ/来歴

cl_type='subcat' の行(カテゴリ階層)はカウントするがまだ保存しない
(将来: 命名/ズームレベル用のカテゴリツリー)。
"""
from __future__ import annotations

import os
import re
import time
from collections import Counter

import numpy as np

from .dumpio import map_chunks, read_json, stream_decompressed, write_json
from .sqlparse import unescape
from .stats import compact_lookup

LT_RE = re.compile(rb"\((\d+),(-?\d+),'((?:[^'\\]|\\.)*)'")
# (cl_from, 'sortkey', 'ts', 'prefix', 'type', collation, target)
CL_RE = re.compile(
    rb"\((\d+),'(?:[^'\\]|\\.)*','\d{4}-[^']*','(?:[^'\\]|\\.)*','(page|subcat|file)',(\d+),(\d+)\)")


def _category_targets(chunk: bytes):
    """linktarget の (行数, カテゴリの lt_id, タイトル)。"""
    rows = LT_RE.findall(chunk)
    ns14 = [(int(i), unescape(t).decode("utf-8", "replace"))
            for i, ns, t in rows if int(ns) == 14]
    return len(rows), np.array([i for i, _ in ns14], np.int64), [t for _, t in ns14]


def _category_links(chunk: bytes):
    """categorylinks の (種類ごとの行数, ページの行の cl_from, cl_target_id)。"""
    rows = CL_RE.findall(chunk)
    kinds = Counter(r[1] for r in rows)
    page = [(int(r[0]), int(r[3])) for r in rows if r[1] == b"page"]
    return kinds, np.array(page, np.int64).reshape(-1, 2)


def build_category_artifacts(catlinks_gz: str, linktarget_gz: str, parsed_dir: str,
                             graph_dir: str, meta_path: str | None = None,
                             chunk_bytes: int = 1 << 24):
    import pyarrow as pa
    import pyarrow.parquet as pq

    t0 = time.time()
    os.makedirs(graph_dir, exist_ok=True)
    article_ids = np.load(os.path.join(parsed_dir, "article_ids.npy"))

    # ---- pass A: linktarget ns14 -> categories table + dense lt_id->cat_id
    chunks = (c for _, c in stream_decompressed(linktarget_gz, chunk_bytes))
    _, lt_ids, cat_titles = zip(*map_chunks(_category_targets, chunks))
    lt_ids = np.concatenate(lt_ids)
    cat_titles = [t for part in cat_titles for t in part]
    K = len(lt_ids)
    max_lt = int(lt_ids.max(initial=0))
    dense = np.full(max_lt + 2, -1, dtype=np.int32)
    dense[lt_ids] = np.arange(K, dtype=np.int32)
    tbl = pa.table({
        "cat_id": pa.array(np.arange(K, dtype=np.int32)),
        "lt_id": pa.array(lt_ids),
        "title": pa.array(cat_titles, type=pa.string()),
    })
    pq.write_table(tbl, os.path.join(graph_dir, "categories.parquet"), compression="zstd")
    print(f"[categories] {K:,} category targets (lt ns14), max_lt={max_lt:,} "
          f"({time.time()-t0:.0f}s)", flush=True)

    # ---- pass B: categorylinks -> (article_idx, cat_id) pairs
    out_bin = os.path.join(graph_dir, "article_categories.bin")
    counters = {"rows": 0, "type_page": 0, "type_subcat": 0, "type_file": 0,
                "cl_from_not_article": 0, "target_not_category": 0, "pairs_kept": 0}
    idx_of = compact_lookup(article_ids)
    chunks = (c for _, c in stream_decompressed(catlinks_gz, chunk_bytes))
    with open(out_bin, "wb") as fout:
        for kinds, page in map_chunks(_category_links, chunks):
            counters["rows"] += kinds.total()
            for k in ("page", "subcat", "file"):
                counters[f"type_{k}"] += kinds[k.encode()]
            cat = dense.take(page[:, 1], mode="clip")     # 末尾は -1(範囲外の番号もここへ来る)
            art = idx_of.take(page[:, 0], mode="clip")
            counters["target_not_category"] += int((cat < 0).sum())
            counters["cl_from_not_article"] += int(((cat >= 0) & (art < 0)).sum())
            pairs = np.stack([art, cat], axis=1)[(cat >= 0) & (art >= 0)]
            pairs.tofile(fout)
            counters["pairs_kept"] += len(pairs)

    meta = read_json(meta_path, {}) or {} if meta_path else {}
    meta["categorylinks"] = {**counters, "n_categories": K,
                             "secs": round(time.time() - t0, 1),
                             "out_bytes": os.path.getsize(out_bin)}
    if meta_path:
        write_json(meta_path, meta)
    else:
        write_json(os.path.join(graph_dir, "catlinks_meta.json"), meta)
    print(f"[catlinks] {counters} ({time.time()-t0:.0f}s)")
    return counters
