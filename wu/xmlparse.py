"""pages-articles XML ダンプからの本文リンク抽出。

「本文リンク」= 記事自身の wikitext ソース内に現れる [[wikilink]]。
トランスクルードされたテンプレート/ナビボックス由来のリンク(pagelinks 表が
平均次数 ~94 へ水増しされる主因)はソースに存在しないため自動的に除外される。
結果は「真の記事グラフ」(想定平均次数 ~30-50)である。

<page> 毎の処理:
  ns != 0 / リダイレクトページは skip
  テキストのクリーニング: <!--コメント-->、<nowiki>、<includeonly> を除去
  [[Target|alias]] -> Target を抽出、#アンカー除去、空白->_、_+ の圧縮、
    ASCII 先頭文字の ucfirst、既知の namespace/interwiki プレフィックスを除去
  blake2b64 ハッシュ -> parsed/ns0_all_hashes.npz との searchsorted join
    (miss = 赤リンク)、rd_map によるリダイレクト解決、セルフループ除去、
    記事単位の重複排除。同じ書き方のリンク先は、担当の範囲ごとに 1 度だけ解決する
  int32 (src_page_id, dst_page_id) ペアを追記 -> graph/edges_body_directed.bin

並列化: multistream 版のダンプは、約 100 ページごとの短い bz2 をつないだもの。
ファイルをバイト位置で区切り、各担当が「自分の範囲で始まる bz2」を先頭の印で見つけて
解く。範囲をまたぐページは、ページの始まりを持つ担当が最後まで読む。結果はファイルの
順に書くので、並列数によらず同じになる。1 本の bz2 でできたファイル(pages-articles)も
読めるが、分けられないので 1 担当で進む。
"""
from __future__ import annotations

import bz2
import io
import os
import re
import time
from concurrent.futures import ProcessPoolExecutor
from itertools import chain

import numpy as np

from .dumpio import write_json
from .sqlparse import h64

try:
    import indexed_bzip2
except ImportError:         # 標準の bz2 で同じ結果になる(build_body_edges が警告する)
    indexed_bzip2 = None

# ---- namespace prefix skip list (built programmatically; correctness comes
# ---- from the hash join anyway - unknown prefixed targets simply miss and
# ---- are counted as red links)
_NS_NAMES = [
    "Special", "特別", "Talk", "ノート", "User", "利用者", "Wikipedia",
    "File", "Image", "ファイル", "MediaWiki", "メディアウィキ",
    "Template", "テンプレート", "Help", "ヘルプ", "Category", "カテゴリ",
    "Portal", "ポータル", "Draft", "下書き", "Module", "モジュール",
    "Book", "TimedText", "Gadget", "Gadget definition", "Media", "メディア",
]
_TALK_SUFFIXES = ["‐トーク", "-トーク", "_トーク", "‐Talk", "-Talk", "_Talk", " talk"]
_INTERWIKI = ["en", "de", "fr", "es", "it", "pt", "ru", "zh", "ko", "simple",
              "commons", "wiktionary", "wikiquote", "ja"]
NS_PREFIXES: set[bytes] = set()
for _nm in _NS_NAMES:
    _b = _nm.encode("utf-8")
    NS_PREFIXES.add(_b)
    for _sfx in _TALK_SUFFIXES:
        NS_PREFIXES.add(_b + _sfx.encode("utf-8"))
for _iw in _INTERWIKI:
    NS_PREFIXES.add(_iw.encode("ascii"))

COMMENT_RE = re.compile(rb"<!--.*?-->", re.S)
REF_RE = re.compile(rb"<ref\b[^>]*/>|<ref\b[^>]*>.*?</ref>", re.S)
NOWIKI_RE = re.compile(rb"<nowiki\s*/>|<nowiki\b[^>]*>.*?</nowiki>", re.S)
INCLUDEONLY_RE = re.compile(rb"<includeonly\b[^>]*>.*?</includeonly>", re.S)
LINK_RE = re.compile(rb"\[\[([^\[\]|]+)(?:\|[^\[\]]*)?\]\]")
UNDERSCORES_RE = re.compile(rb"_+")


def normalize_target(t: bytes) -> bytes | None:
    t = t.split(b"#", 1)[0]          # drop #anchor
    t = t.strip()
    if not t:
        return None
    while t.startswith(b":"):        # forced links :Category:...
        t = t[1:]
    t = t.replace(b" ", b"_")
    t = UNDERSCORES_RE.sub(b"_", t)
    t = t.strip(b"_")
    if not t:
        return None
    c0 = t[:1]
    if c0.isascii() and c0.islower():  # MediaWiki ucfirst
        t = c0.upper() + t[1:]
    return t


NS_PREFIXES_LOWER = {p.lower() for p in NS_PREFIXES}


def _prefix_skipped(t: bytes) -> bool:
    if b":" not in t:
        return False
    p = t.split(b":", 1)[0]
    if p in NS_PREFIXES:
        return True
    pl = p.lower()  # normalize_target may have uppercased the first letter (en: -> En:)
    return pl.isascii() and pl in NS_PREFIXES_LOWER


# ---- ダンプの分割読み ---------------------------------------------------------

SPAN = 24 << 20      # 1 回の担当が受け持つ、圧縮されたままの大きさ
READ = 1 << 20
MAGIC = re.compile(rb"BZh[1-9]1AY&SY")   # bz2 の先頭 + 最初のブロックの印
MAGIC_LEN = 10


def _find_stream(f, start: int, end: int) -> int:
    """[start, end) で始まる最初の bz2 の位置。無ければ -1。"""
    f.seek(start)
    at, tail = start, b""
    while at - len(tail) < end:
        data = f.read(READ)
        if not data:
            return -1
        buf = tail + data
        m = MAGIC.search(buf)
        if m:
            pos = at - len(tail) + m.start()
            return pos if pos < end else -1
        tail = buf[-(MAGIC_LEN - 1):]
        at += len(data)
    return -1


def _streams(f, start: int):
    """start から bz2 を順に解く。(その bz2 の開始位置, 解いた中身の断片) を返す。"""
    f.seek(start)
    pos, raw = start, b""
    while True:
        dec, used = bz2.BZ2Decompressor(), 0
        while not dec.eof:
            if not raw:
                raw = f.read(READ)
                if not raw:
                    if used:
                        raise EOFError(f"bz2 が途中で切れています(位置 {pos:,})")
                    return
            used += len(raw)
            out = dec.decompress(raw)
            raw = dec.unused_data if dec.eof else b""
            used -= len(raw)
            yield pos, out
        pos += used


def _decompressed(path: str, f, start: int, end: int):
    """[start, end) で始まる bz2 をまとめて解き、続けて end 以降の bz2 を順に解く。

    返り値は _streams と同じ(前半の位置は、すべて start とする)。
    """
    size = os.fstat(f.fileno()).st_size
    stop = _find_stream(f, end, size) if end < size else -1
    if stop < 0:
        stop = size
    f.seek(start)
    raw = path if (start, stop) == (0, size) else io.BytesIO(f.read(stop - start))
    with indexed_bzip2.open(raw, parallelization=1) as z:
        while True:
            try:
                data = z.read(READ)
            except RuntimeError as e:       # 途中で切れている・検査値が合わない
                raise EOFError(f"bz2 を解けません(位置 {start:,}〜{stop:,}): {e}") from e
            if not data:
                break
            yield start, data
    if stop < size:
        yield from _streams(f, stop)


def iter_pages(path: str, start: int, end: int):
    """[start, end) で始まる bz2 の中で始まるページを、<page>…</page> のまま返す。"""
    with open(path, "rb") as f:
        first = _find_stream(f, start, end)
        if first < 0:
            return
        buf = b""
        for pos, data in (_decompressed(path, f, first, end) if indexed_bzip2
                          else _streams(f, first)):
            # 担当の範囲を過ぎたら、始まっているページの続きだけを読む。始まりの印が
            # ちょうど切れ目にかかることもあるので、「<」以降が残る限りは続ける。
            if pos >= end:
                at = buf.find(b"<page>")
                if at < 0:
                    at = buf.rfind(b"<")
                    if at < 0 or not b"<page>".startswith(buf[at:]):
                        return
                buf = buf[at:] + data
                stop = buf.find(b"</page>")
                if buf.startswith(b"<page>") and stop >= 0:
                    yield buf[: stop + 7]
                    return
                if not buf.startswith(b"<page>"[: len(buf)]):
                    return
                continue
            buf += data
            at = 0
            while (i := buf.find(b"<page>", at)) >= 0 and (j := buf.find(b"</page>", i)) >= 0:
                yield buf[i : j + 7]
                at = j + 7
            buf = buf[at:]


# ---- リンクの解決 -------------------------------------------------------------

COUNTERS = ("pages_seen", "ns_nonzero_skipped", "redirect_pages_skipped", "articles",
            "links_found", "links_prefixed_skipped", "links_redlink",
            "links_dangling_redirect", "links_self", "links_dup_within_article",
            "edges_kept")
_W = {}


def _init(parsed_dir, strip_refs):
    z = np.load(os.path.join(parsed_dir, "ns0_all_hashes.npz"))
    rd = np.load(os.path.join(parsed_dir, "rd_map.npz"))
    _W.update(h=z["hashes"], pid=z["page_ids"], rd_from=rd["rd_from"],
              rd_final=rd["rd_final"], strip_refs=strip_refs)


NS_RE = re.compile(rb"<ns>\s*(-?\d+)\s*</ns>")
ID_RE = re.compile(rb"<id>\s*(\d+)\s*</id>")
TEXT_RE = re.compile(rb"<text\b[^>]*(?<!/)>(.*?)</text>", re.S)
CHARREF_RE = re.compile(rb"&#(?:x([0-9a-fA-F]+)|(\d+));")


def _unescape_xml(b: bytes) -> bytes:
    if b"&" not in b:
        return b
    b = b.replace(b"&lt;", b"<").replace(b"&gt;", b">").replace(b"&quot;", b'"').replace(b"&apos;", b"'")
    b = CHARREF_RE.sub(lambda m: chr(int(m[1], 16) if m[1] else int(m[2])).encode("utf-8"), b)
    return b.replace(b"&amp;", b"&")


def _links(text: bytes) -> list[bytes]:
    """本文(XML のまま)→ [[リンク]] の先の書かれ方。"""
    tb = _unescape_xml(text)
    tb = INCLUDEONLY_RE.sub(b"", COMMENT_RE.sub(b"", NOWIKI_RE.sub(b"", tb)))
    if _W["strip_refs"]:
        tb = REF_RE.sub(b"", tb)
    return LINK_RE.findall(tb)


# リンク先の記事が無い理由(_resolve が page_id の代わりに返す)
NO_TARGET, PREFIXED, REDLINK, DANGLING = 0, -1, -2, -3


def _resolve(raw: list[bytes]) -> np.ndarray:
    """リンク先の書かれ方 → 記事の page_id(リダイレクト解決済み)。無ければ理由の番号。"""
    out = np.full(len(raw), NO_TARGET, np.int64)
    at, hashes = [], []
    for k, t in enumerate(map(normalize_target, raw)):
        if t is None:
            continue
        if _prefix_skipped(t):
            out[k] = PREFIXED
        else:
            at.append(k)
            hashes.append(h64(t))
    all_h, rd_from = _W["h"], _W["rd_from"]
    hv = np.array(hashes, np.uint64)
    pos = np.minimum(np.searchsorted(all_h, hv), len(all_h) - 1)
    dst = np.where(all_h[pos] == hv, _W["pid"][pos], REDLINK)
    if len(rd_from):
        pos = np.minimum(np.searchsorted(rd_from, dst), len(rd_from) - 1)
        final = _W["rd_final"][pos]
        dst = np.where(rd_from[pos] == dst, np.where(final == 0, DANGLING, final), dst)
    out[at] = dst
    return out


def _span_edges(task):
    """担当の範囲 → (int32 の (src, dst) の並び, 件数の内訳)。"""
    c = dict.fromkeys(COUNTERS, 0)
    pids, links = [], []
    for raw in iter_pages(*task):
        c["pages_seen"] += 1
        body = raw.find(b"<revision>")
        head = raw[:body] if body >= 0 else raw
        ns = NS_RE.search(head)
        if not ns or int(ns[1]) != 0:
            c["ns_nonzero_skipped"] += 1
            continue
        if b"<redirect" in head:
            c["redirect_pages_skipped"] += 1
            continue
        c["articles"] += 1
        text = TEXT_RE.search(raw, max(body, 0))
        pids.append(int(ID_RE.search(head)[1]))
        links.append(_links(text[1]) if text else [])
    flat = list(chain.from_iterable(links))
    c["links_found"] = len(flat)
    if not flat:
        return b"", c
    known = {t: k for k, t in enumerate(dict.fromkeys(flat))}
    dst = _resolve(list(known))[np.fromiter(map(known.__getitem__, flat), np.int64, len(flat))]
    row = np.repeat(np.arange(len(pids)), [len(x) for x in links])
    pids = np.array(pids, np.int64)
    for key, why in (("links_prefixed_skipped", PREFIXED), ("links_redlink", REDLINK),
                     ("links_dangling_redirect", DANGLING)):
        c[key] = int((dst == why).sum())
    loops = dst == pids[row]
    c["links_self"] = int(loops.sum())
    keep = (dst > 0) & ~loops
    # 記事ごとに重複を除く(記事はダンプの順、リンク先は番号の順)
    uniq = np.unique(row[keep] << 32 | dst[keep])
    c["links_dup_within_article"] = int(keep.sum()) - len(uniq)
    c["edges_kept"] = len(uniq)
    return np.stack([pids[uniq >> 32], uniq & 0xFFFFFFFF], axis=1).astype(np.int32).tobytes(), c


def build_body_edges(xml_paths, parsed_dir: str, out_bin: str, meta_path: str,
                     strip_refs: bool = False, jobs: int = 0, span: int = SPAN):
    """XML ダンプ(1 つ以上の bz2。ページの並び順に渡す)→ 本文リンクのエッジ。"""
    t0 = last = time.time()
    tasks = [(str(p), a, min(a + span, size)) for p in xml_paths
             for size in [os.path.getsize(p)] for a in range(0, size, span)]
    counters = dict.fromkeys(COUNTERS, 0)
    if indexed_bzip2 is None:
        print("[body] 警告: indexed_bzip2 が無いため、標準の bz2 で解凍します(結果は同じで、"
              "遅くなります。pip install -r requirements.txt で入ります)", flush=True)
    os.makedirs(os.path.dirname(out_bin), exist_ok=True)
    tmp = f"{out_bin}.tmp"      # 途中で止まったものを、完成品と間違えない
    jobs = jobs or os.cpu_count() or 2
    with open(tmp, "wb") as fout, ProcessPoolExecutor(
            min(jobs, len(tasks)), initializer=_init,
            initargs=(str(parsed_dir), strip_refs)) as pool:
        for k, (blob, c) in enumerate(pool.map(_span_edges, tasks), 1):
            fout.write(blob)
            for key, v in c.items():
                counters[key] += v
            if time.time() - last > 30:
                last = time.time()
                print(f"  body: {k / len(tasks):.0%} articles={counters['articles']:,} "
                      f"edges={counters['edges_kept']:,} ({last - t0:.0f}s)", flush=True)
    os.replace(tmp, out_bin)
    write_json(meta_path, {"counters": counters, "secs": round(time.time() - t0, 1),
                           "jobs": jobs, "out_bytes": os.path.getsize(out_bin),
                           "sources": [os.path.basename(p) for p in xml_paths],
                           "strip_refs": strip_refs})
    print(f"[body] done: articles={counters['articles']:,} edges={counters['edges_kept']:,} "
          f"avg_body_outdeg={counters['edges_kept'] / max(1, counters['articles']):.1f} "
          f"redlinks={counters['links_redlink']:,} "
          f"prefixed_skipped={counters['links_prefixed_skipped']:,} "
          f"({time.time() - t0:.0f}s)")
    return counters
