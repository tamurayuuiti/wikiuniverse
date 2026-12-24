"""pagelinks.sql.gz のストリーム解析 -> 解決済み ns0 記事->記事エッジリスト(int32 バイナリ)。

スキーマ(2026 ダンプ): pagelinks(pl_from, pl_from_namespace, pl_target_id)
  pl_target_id -> linktarget(lt_id, lt_namespace, lt_title)

リンク先は linktarget の番号(1 千万種)で決まるので、行ごとではなく番号ごとに 1 度だけ
解決して表にする(_target_table)。行の処理は表引きだけになる:
  1. pl_from_namespace == 0 の行を残す
  2. pl_from がリダイレクトページ・記事でないページの行を落とす
  3. lt_id -> リンク先の page_id(非 ns0・赤リンク・宙づりのリダイレクトは落とす)
  4. セルフループを除去し、(src, dst) int32 ペアを edges_ns0.bin へ追記

チェックポイント付き: (処理し終えた行の終わりの、解凍後オフセット)が永続化されるため、
中断した実行は gzip ストリームの高速送りから再開できる。force=True は記録を使わず、
最初から作り直す。
"""
from __future__ import annotations

import itertools
import os
import re
import time

import numpy as np
import pyarrow as pa
import pyarrow.csv as pacsv

from .dumpio import read_ahead, read_json, stream_decompressed, write_json

PL_RE = re.compile(rb"\((\d+),(-?\d+),(\d+)\)")
# 行の並びを CSV に直すための変換: 「)」を改行にし、数字・「,」「-」・改行のほかは消す
_TO_CSV = bytes(10 if c == ord(")") else c for c in range(256))
_DROP = bytes(c for c in range(256) if c not in b"0123456789,-)\r\n")
NON_NS0, REDLINK, DANGLING = 0, -1, -2      # _target_table の、リンク先が無い理由


def _parse_rows(chunk: bytes):
    """「(数, 数, 数)」の並び → 3 列。"""
    if b"--" in chunk or b"/*" in chunk or b"CREATE" in chunk:   # ダンプの前書き・後書きを含む
        flat = itertools.chain.from_iterable(PL_RE.findall(chunk))
        return np.fromiter(map(int, flat), np.int64).reshape(-1, 3).T
    csv = chunk.lstrip(b", ;\r\n").replace(b"),", b")").translate(_TO_CSV, _DROP)
    if not csv.strip():
        return np.zeros((3, 0), np.int64)
    names = ["from", "ns", "target"]
    t = pacsv.read_csv(
        pa.py_buffer(csv), read_options=pacsv.ReadOptions(column_names=names),
        convert_options=pacsv.ConvertOptions(column_types=dict.fromkeys(names, pa.int64())))
    return [t[k].to_numpy() for k in names]


def _target_table(lt_hash, all_h, all_pid, rd_from, rd_final) -> np.ndarray:
    """lt_id → リンク先の記事の page_id(リダイレクト解決済み)。無ければ理由の番号(0 以下)。"""
    table = np.full(len(lt_hash) + 1, NON_NS0, np.int32)    # 末尾は、表に無い番号のため
    at = np.flatnonzero(lt_hash)
    hv = lt_hash[at]
    pos = np.minimum(np.searchsorted(all_h, hv), len(all_h) - 1)
    dst = np.where(all_h[pos] == hv, all_pid[pos], REDLINK)
    if len(rd_from):
        pos = np.minimum(np.searchsorted(rd_from, dst), len(rd_from) - 1)
        final = np.where(rd_final[pos] == 0, DANGLING, rd_final[pos])
        dst = np.where(rd_from[pos] == dst, final, dst)
    table[at] = dst
    return table


def build_edges(pagelinks_gz: str, parsed_dir: str, out_bin: str, ckpt_path: str,
                chunk_bytes: int = 1 << 24, log_every: float = 30.0,
                force: bool = False):
    t0 = time.time()
    z = np.load(os.path.join(parsed_dir, "ns0_all_hashes.npz"))
    all_h, all_pid = z["hashes"], z["page_ids"]
    article_ids = np.load(os.path.join(parsed_dir, "article_ids.npy"))
    lt_hash = np.load(os.path.join(parsed_dir, "lt_hash_ns0.npy"))
    rd = np.load(os.path.join(parsed_dir, "rd_map.npz"))
    rd_from, rd_final = rd["rd_from"], rd["rd_final"]

    if force and os.path.exists(ckpt_path):     # 先に消す: 途中で止まっても、前回の記録を信じない
        os.remove(ckpt_path)
    ck = read_json(ckpt_path, None)
    counters = {
        "rows_total": 0, "from_non_ns0": 0, "src_is_redirect": 0, "src_not_article": 0,
        "target_non_ns0": 0, "target_redlink": 0, "target_dangling_redirect": 0,
        "self_loops": 0, "kept": 0,
    }
    skip_to = 0
    if ck and ck.get("state") != "done":
        skip_to = ck["decomp_offset"]
        counters.update(ck["counters"])
        print(f"[resume] from decomp_offset={skip_to/1e9:.2f}GB kept={counters['kept']:,}")
    elif ck and ck.get("state") == "done":
        print("[skip] edges already built")
        counters.update(ck.get("counters", {}))
        return counters

    os.makedirs(os.path.dirname(out_bin), exist_ok=True)
    fmode = "r+b" if (skip_to and os.path.exists(out_bin)) else "wb"
    fout = open(out_bin, fmode)
    if skip_to:
        fout.seek(counters["kept"] * 8)
        fout.truncate()

    target_of = _target_table(lt_hash, all_h, all_pid, rd_from, rd_final)
    del z, all_h, all_pid, lt_hash
    # page_id → 1 = 記事 / 2 = リダイレクト / 0 = どちらでもない(末尾は、範囲外の番号のため)
    kind = np.zeros(int(max(article_ids.max(initial=0), rd_from.max(initial=0))) + 2, np.uint8)
    kind[article_ids] = 1
    kind[rd_from] = 2

    last_log = t0
    carry = b""
    off = skip_to
    for off, chunk in read_ahead(stream_decompressed(pagelinks_gz, chunk_bytes, skip_to=skip_to)):
        # cut at last complete tuple; carry the remainder to the next chunk
        chunk = carry + chunk
        cut = chunk.rfind(b")")
        if cut < 0:
            carry = chunk
            continue
        carry = chunk[cut + 1 :]
        src, ns, lt = _parse_rows(chunk[: cut + 1])
        counters["rows_total"] += len(src)

        m = ns == 0
        counters["from_non_ns0"] += int(len(m) - m.sum())
        k = kind.take(src, mode="clip")
        counters["src_is_redirect"] += int((m & (k == 2)).sum())
        counters["src_not_article"] += int((m & (k == 0)).sum())
        m &= k == 1
        src, dst = src[m], target_of.take(lt[m], mode="clip")
        for key, why in (("target_non_ns0", NON_NS0), ("target_redlink", REDLINK),
                         ("target_dangling_redirect", DANGLING)):
            counters[key] += int((dst == why).sum())
        m = dst > 0
        loops = src == dst
        counters["self_loops"] += int(loops.sum())
        m &= ~loops
        np.stack([src[m], dst[m]], axis=1).astype(np.int32).tofile(fout)
        counters["kept"] += int(m.sum())

        now = time.time()
        if now - last_log > log_every:
            gb = off / 1e9
            speed = (off - skip_to) / max(now - t0, 1e-9) / 1e6
            print(f"  edges: {gb:.2f}GB decomp, rows={counters['rows_total']:,}, "
                  f"kept={counters['kept']:,}, {speed:.0f}MB/s, {now-t0:.0f}s", flush=True)
            fout.flush()
            write_json(ckpt_path, {"decomp_offset": off - len(carry), "counters": counters,
                                   "state": "running"})
            last_log = now

    fout.flush()
    fout.close()
    write_json(ckpt_path, {"decomp_offset": off, "counters": counters, "state": "done",
                           "secs": round(time.time() - t0, 1),
                           "out_bytes": os.path.getsize(out_bin)})
    print(f"[edges] done: {counters}")
    return counters
