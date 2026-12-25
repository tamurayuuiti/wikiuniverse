# wu/atlas/quotes.py — 「なぜ繋がるのか」の一文を、ダンプの本文から抜き出す
#
# 責務:
# - (リンク元, リンク先) の組ごとに、リンク元の本文でリンク先に触れている一文を探す。
#   静的サイトの「おまかせの航路」が、Wikipedia を読まずに見せるために使う。
#
# 注意:
# - wikitext を組版はしない。テンプレート・表・脚注・画像は取り除き、残った地の文と
#   箇条書きだけを見る。取り除いた中にしかリンクが無い組は、答えに含めない
#   (画面側が Wikipedia の本文から探す)。
# - 文の切り出し(sentence)は viewer/src/data/reason.ts の sentenceAt と同じ規則。

from __future__ import annotations

import html
import os
import re
from concurrent.futures import ProcessPoolExecutor

from .. import xmlparse

OPEN, CLOSE = "\x01", "\x02"
REACH = 58
_W = {}

# 崩れた wikitext でも時間が延びないよう、後戻りをさせない(*+)。
DROP = re.compile(r"<!--.*?-->|<ref\b[^>]*/>|<ref\b[^>]*>.*?</ref>|<includeonly\b[^>]*>.*?</includeonly>"
                  r"|<(gallery|math|timeline|syntaxhighlight|score|nowiki)\b[^>]*>.*?</\1>|__[A-Z]+__", re.S | re.I)
# 中の文字を残すテンプレート(言語の印・仮リンク・ルビ)
KEEP = re.compile(r"\{\{\s*(?:lang\|[^{}|]*+|(?:lang-[a-z-]++|仮リンク|ruby|読み仮名)\s*+)\|((?:\[\[[^\[\]]*+\]\]|[^{}|\[]|\[(?!\[))*+)[^{}]*+\}\}", re.I)
TEMPLATE = re.compile(r"\{\{[^{}]*+\}\}")
TABLE = re.compile(r"^[ :*]*\{\|(?:(?!^[ :*]*\{\|).)*?^\s*\|\}", re.S | re.M)
FILE = re.compile(r"\[\[\s*(?:file|image|ファイル|画像|category|カテゴリ)\s*:(?:[^\[\]]|\[\[[^\[\]]*+\]\]|\[[^\[\]]*+\])*+\]\]", re.I)
LINK = re.compile(r"\[\[([^\[\]|]+)(?:\|([^\[\]]*))?\]\]")
HEAD = re.compile(r"^(={2,6})\s*(.*?)\s*\1\s*$")
TAG = re.compile(r"<[^<>]*>")
EXTERNAL = re.compile(r"\[(?:https?:)?//[^\s\]]+\s*([^\]]*)\]")
HOLLOW = re.compile(r"[（(][\s、,;；:：/]*[）)]")      # 中身を取り除いた後の括弧


def _until_stable(rx: re.Pattern, to, text: str) -> str:
    """入れ子を内側から順に置き換える。"""
    while True:
        text, n = rx.subn(to, text)
        if not n:
            return text


def clean(text: str) -> str:
    """wikitext → リンク([[…]])と見出しだけが残る文章。"""
    text = html.unescape(DROP.sub("", text)).replace("\xa0", " ")
    while True:
        text, n = KEEP.subn(r"\1", text)
        text, m = TEMPLATE.subn("", text)
        if not n + m:
            break
    text = _until_stable(TABLE, "", text)
    text = _until_stable(FILE, "", text)
    text = EXTERNAL.sub(r"\1", text.replace("'''", "").replace("''", ""))
    return TAG.sub("", re.sub(r"<br\s*/?>", " ", text, flags=re.I))


def sentence(marked: str) -> tuple[str, str, str] | None:
    """OPEN〜CLOSE で印を付けた語を含む一文 (前, 語, 後)。長い文は語の前後だけを残す。"""
    text = re.sub(r"\s+", " ", re.sub(r"\[(?:注釈?|注)? ?\d+\]", "", marked))
    i, j = text.find(OPEN), text.find(CLOSE)
    if i < 0 or j < i:
        return None
    before, after = text[:i], text[j + 1:]
    before = before[before.rfind("。") + 1:].lstrip()
    end = after.find("。")
    after = (after if end < 0 else after[:end + 1]).rstrip()
    if len(before) > REACH:
        before = "…" + before[-REACH:]
    if len(after) > REACH:
        after = after[:REACH] + "…"
    return before, text[i + 1:j], after


def _plain(m: re.Match) -> str:
    label = m[1] if m[2] is None else m[2]
    return label.strip().lstrip(":")


def quotes(text: str, wants: dict[str, int]) -> dict[int, list[str]]:
    """wikitext と、{リンクの書かれ方: 行き先} → {行き先: [前, 語, 後, 節]}。地の文を箇条書きより優先する。"""
    best, section = {}, ""
    for line in clean(text).split("\n"):
        if h := HEAD.match(line):
            if len(h[1]) < 5:
                section = LINK.sub(_plain, h[2])
            continue
        if line.lstrip().startswith(("|", "!", "{|")):       # 閉じていない表の残り
            continue
        rank = 1 if line[:1] in "*#:; " else 0
        body = line.lstrip("*#:; ")
        for m in LINK.finditer(body):
            to = wants.get(m[1])
            if to is None or (to in best and best[to][0] <= rank) or not _plain(m):
                continue
            marked = (LINK.sub(_plain, body[:m.start()]) + OPEN + _plain(m) + CLOSE
                      + LINK.sub(_plain, body[m.end():]))
            s = sentence(HOLLOW.sub("", marked))
            if s and not re.search(r"\{\{|\}\}|\{\||\|\}|\[\[|\]\]", "".join(s)):
                best[to] = (rank, [*s, section])
    return {to: q for to, (_, q) in best.items()}


# ---- ダンプを読む -------------------------------------------------------------

def _init(parsed_dir, want):
    xmlparse._init(parsed_dir, False)
    _W["want"] = want


def _span_quotes(task):
    out = {}
    for raw in xmlparse.iter_pages(*task):
        body = raw.find(b"<revision>")
        head = xmlparse.ID_RE.search(raw[:body] if body >= 0 else raw)
        src = int(head[1]) if head else 0
        if src not in _W["want"]:
            continue
        found = xmlparse.TEXT_RE.search(raw, max(body, 0))
        if not found:
            continue
        text = xmlparse._unescape_xml(found[1]).decode("utf-8", "replace")
        names = list(dict.fromkeys(html.unescape(m[1]) for m in LINK.finditer(text)))
        to = xmlparse._resolve([t.encode() for t in names]).tolist() if names else []
        wants = {t: p for t, p in zip(names, to) if p in _W["want"][src]}
        out.update({(src, p): q for p, q in quotes(text, wants).items()})
    return out


def find(xml_paths, parsed_dir, pairs, jobs: int, log=print) -> dict[tuple[int, int], list[str]]:
    """(リンク元, リンク先) の page_id の組 → [前, 語, 後, 節]。見つからない組は含めない。"""
    want = {}
    for a, b in pairs:
        want.setdefault(a, set()).add(b)
    tasks = [(str(p), a, min(a + xmlparse.SPAN, size)) for p in xml_paths
             for size in [os.path.getsize(p)] for a in range(0, size, xmlparse.SPAN)]
    got = {}
    with ProcessPoolExecutor(min(jobs, len(tasks)), initializer=_init, initargs=(str(parsed_dir), want)) as pool:
        for k, part in enumerate(pool.map(_span_quotes, tasks), 1):
            got.update(part)
            if k % 60 == 0:
                log(f"つながりの一文 {k / len(tasks):.0%}")
    return got
