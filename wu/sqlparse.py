"""Wikimedia SQL ダンプのストリーミングパーサ -> コンパクトな numpy/parquet 成果物。

文字列タイトルはすべて blake2b(digest_size=8) でハッシュ化し、join は巨大な
Python dict ではなくソート済み配列の searchsorted で行う(低 RAM)。
"""
from __future__ import annotations

import os
import re
import time

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .dumpio import map_chunks, read_json, stream_decompressed, write_json
from hashlib import blake2b

# ---------------------------------------------------------------- hashing ---

_ESCAPES = {
    ord("\\"): ord("\\"),  # placeholder, handled by _unescape
}
_UNESC_MAP = {
    "0": b"\0", "b": b"\b", "n": b"\n", "r": b"\r", "t": b"\t",
    "Z": b"\x1a", "\\": b"\\", "'": b"'", '"': b'"',
}
_UNESC_RE = re.compile(rb"\\(.)", re.S)


def unescape(s: bytes) -> bytes:
    if b"\\" not in s:
        return s
    return _UNESC_RE.sub(lambda m: _UNESC_MAP.get(m.group(1).decode("latin1"), m.group(1)), s)


def h64(title: bytes) -> int:
    """(正規化された=アンダースコア区切りの)タイトルの決定的な 64bit ハッシュ。"""
    v = int.from_bytes(blake2b(title, digest_size=8).digest(), "big")
    return v if v != 0 else 1  # 0 is the 'missing' sentinel


# ------------------------------------------------------- page.sql.gz parse --

# (page_id, page_namespace, page_title, page_is_redirect, ...)
PAGE_RE = re.compile(rb"\((\d+),(-?\d+),'((?:[^'\\]|\\.)*)',(\d+)")


def _page_rows(chunk: bytes):
    """(行数, ns0 の page_id, ハッシュ, 記事か, 記事のタイトル)。"""
    rows = PAGE_RE.findall(chunk)
    ns0 = [(int(i), unescape(t), r == b"0") for i, ns, t, r in rows if int(ns) == 0]
    return (len(rows), np.array([i for i, _, _ in ns0], np.int64),
            np.array([h64(t) for _, t, _ in ns0], np.uint64),
            np.array([a for _, _, a in ns0], bool),
            pa.array([t.decode("utf-8", "replace") for _, t, a in ns0 if a], pa.string()))


def build_page_artifacts(page_gz: str, parsed_dir: str, meta_path: str, chunk_bytes=1 << 24):
    """page.sql.gz の解析 ->
      articles.parquet        : page_id, title(str)(ns0・非リダイレクト)、page_id 順ソート
      ns0_all_hashes.npz      : 全 ns0 ページ(記事+リダイレクト)のソート済みハッシュ + page_id
      article_ids.npy         : ns0 非リダイレクト記事のソート済み page_id(int64)
    """
    os.makedirs(parsed_dir, exist_ok=True)
    t0 = time.time()
    schema = pa.schema([("page_id", pa.int64()), ("title", pa.string())])
    ids, hashes, arts, n_rows = [], [], [], 0
    chunks = (c for _, c in stream_decompressed(page_gz, chunk_bytes))
    with pq.ParquetWriter(os.path.join(parsed_dir, "articles.parquet"), schema,
                          compression="zstd") as writer:
        for n, pid, hv, art, titles in map_chunks(_page_rows, chunks):
            n_rows += n
            ids.append(pid)
            hashes.append(hv)
            arts.append(art)
            if len(titles):
                writer.write_table(pa.table({"page_id": pid[art], "title": titles},
                                            schema=schema))
    ai, ah, art = np.concatenate(ids), np.concatenate(hashes), np.concatenate(arts)
    counts = {"rows": n_rows, "ns0": len(ai), "ns0_redirect": int((~art).sum()),
              "ns0_article": int(art.sum())}

    # articles sorted by page_id (dump is PK order, but sort to be safe) + parallel hash array
    aids, ahas = ai[art], ah[art]
    o2 = np.argsort(aids, kind="stable")
    np.save(os.path.join(parsed_dir, "article_ids.npy"), aids[o2])
    np.save(os.path.join(parsed_dir, "article_hashes_sorted_by_id.npy"), ahas[o2])

    # sort all-ns0 table by hash for searchsorted joins
    order = np.argsort(ah, kind="stable")
    np.savez(os.path.join(parsed_dir, "ns0_all_hashes.npz"), hashes=ah[order], page_ids=ai[order])

    meta = read_json(meta_path, {}) or {}
    meta["page"] = {**counts, "secs": round(time.time() - t0, 1),
                    "max_page_id": int(aids.max()) if len(aids) else 0}
    write_json(meta_path, meta)
    print(f"[page] {counts} in {time.time()-t0:.0f}s")
    return counts


# ------------------------------------------------- linktarget.sql.gz parse --

LT_RE = re.compile(rb"\((\d+),(-?\d+),'((?:[^'\\]|\\.)*)'")


def _linktarget_rows(chunk: bytes):
    """(行数, ns0 の lt_id, ハッシュ)。"""
    rows = LT_RE.findall(chunk)
    ns0 = [(int(i), h64(unescape(t))) for i, ns, t in rows if int(ns) == 0]
    return (len(rows), np.array([i for i, _ in ns0], np.int64),
            np.array([h for _, h in ns0], np.uint64))


def build_linktarget_artifacts(lt_gz: str, parsed_dir: str, meta_path: str, chunk_bytes=1 << 24):
    """linktarget.sql.gz の解析 -> lt_hash_ns0.npy: lt_id で索引される dense int64 配列。
    ns0 ターゲットは blake2b64(lt_title)、欠落/非 ns0 は 0 を保持する。"""
    t0 = time.time()
    chunks = (c for _, c in stream_decompressed(lt_gz, chunk_bytes))
    n_rows, ids, hashes = zip(*map_chunks(_linktarget_rows, chunks))
    ids, hashes = np.concatenate(ids), np.concatenate(hashes)
    counts = {"rows": sum(n_rows), "ns0": len(ids)}
    max_id = int(ids.max(initial=0))
    dense = np.zeros(max_id + 2, dtype=np.uint64)
    dense[ids] = hashes
    np.save(os.path.join(parsed_dir, "lt_hash_ns0.npy"), dense)
    meta = read_json(meta_path, {}) or {}
    meta["linktarget"] = {**counts, "max_lt_id": max_id, "secs": round(time.time() - t0, 1)}
    write_json(meta_path, meta)
    print(f"[linktarget] {counts} max_lt_id={max_id:,} in {time.time()-t0:.0f}s")
    return counts


# ---------------------------------------------------- redirect.sql.gz parse --

RD_RE = re.compile(rb"\((\d+),(-?\d+),'((?:[^'\\]|\\.)*)','((?:[^'\\]|\\.)*)'")


def _redirect_rows(chunk: bytes):
    """(行数, ns0 のリダイレクト元, 先のハッシュ)。別サイトへのリダイレクト(rd_interwiki)は除く。"""
    rows = RD_RE.findall(chunk)
    ns0 = [(int(i), h64(unescape(t))) for i, ns, t, iw in rows if int(ns) == 0 and iw == b""]
    return (len(rows), np.array([i for i, _ in ns0], np.int64),
            np.array([h for _, h in ns0], np.uint64))


def build_redirect_artifacts(rd_gz: str, parsed_dir: str, meta_path: str, chunk_bytes=1 << 24):
    """redirect.sql.gz の解析 -> rd_map.npz {rd_from(ソート済み int64), rd_final(int64 page_id, 0=宙づり)}

    ターゲットは ns0 ハッシュ表に対して解決する。チェーンは最大 10 hop まで
    追跡する。最終ターゲットが記事でない場合(欠落/リダイレクトループ)は 0 になる。
    """
    z = np.load(os.path.join(parsed_dir, "ns0_all_hashes.npz"))
    all_h, all_pid = z["hashes"], z["page_ids"]
    article_ids = np.load(os.path.join(parsed_dir, "article_ids.npy"))

    t0 = time.time()
    chunks = (c for _, c in stream_decompressed(rd_gz, chunk_bytes))
    n_rows, froms, hashes = zip(*map_chunks(_redirect_rows, chunks))
    rf, hv = np.concatenate(froms), np.concatenate(hashes)
    pos = np.minimum(np.searchsorted(all_h, hv), len(all_h) - 1)
    found = all_h[pos] == hv
    rt = np.where(found, all_pid[pos], 0)
    counts = {"rows": sum(n_rows), "ns0_local": len(rf), "target_found": int(found.sum()),
              "dangling": int((~found).sum())}
    o = np.argsort(rf, kind="stable")
    rf, rt = rf[o], rt[o]

    # chase chains (vectorized, max 10 hops)
    cur = rt.copy()
    for _ in range(10):
        pos = np.searchsorted(rf, cur)
        pos_c = np.clip(pos, 0, len(rf) - 1) if len(rf) else pos
        if len(rf) == 0:
            break
        hit = (cur != 0) & (rf[pos_c] == cur)
        if not hit.any():
            break
        cur[hit] = rt[pos_c[hit]]
    # final must be an existing article
    pos = np.searchsorted(article_ids, cur)
    pos_c = np.clip(pos, 0, len(article_ids) - 1)
    ok = (cur != 0) & (article_ids[pos_c] == cur)
    final = np.where(ok, cur, 0)
    counts["final_resolved"] = int(ok.sum())
    np.savez(os.path.join(parsed_dir, "rd_map.npz"), rd_from=rf, rd_final=final)
    meta = read_json(meta_path, {}) or {}
    meta["redirect"] = {**counts, "secs": round(time.time() - t0, 1)}
    write_json(meta_path, meta)
    print(f"[redirect] {counts} in {time.time()-t0:.0f}s")
    return counts
