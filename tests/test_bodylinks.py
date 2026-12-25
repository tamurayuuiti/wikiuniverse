"""Regression test for wu/xmlparse.build_body_edges (E3 body-text link graph).

Re-uses the synthetic SQL fixture universe from test_synthetic (記事_00..59 +
redirects) and adds a small MediaWiki-style XML dump (WITH default xmlns, like
real dumps) exercising:
  - alias links [[T|alias]], anchors [[T#sec]], duplicates
  - redirect resolution + self-link drop after resolution
  - [[Category:...]] / [[en:...]] prefix skips
  - <!-- comment -->, <nowiki>, <includeonly> suppression
  - links inside template CALL parameters and <ref> are KEPT (own source)
  - ns != 0 pages and <redirect/> pages skipped
  - ASCII ucfirst normalization
"""
import bz2
import os
import re
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

from fixture import BASE, build_fixtures  # noqa: E402
from wu.atlas import quotes  # noqa: E402

XML = """<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11">
  <page>
    <title>記事_00</title><ns>0</ns><id>1000</id>
    <revision><text xml:space="preserve">本文 [[記事_01]] と [[記事_01|エイリアス]] と
[[リダイレクト元A]](解決後自分自身) と [[記事_02#セクション]] と [[Category:テスト]] と
[[en:Article]] と &lt;!-- [[記事_03]] --&gt; と &lt;nowiki&gt;[[記事_04]]&lt;/nowiki&gt; と
{{Navbox|param=[[記事_05]]}} と &lt;ref&gt;[[記事_06]]&lt;/ref&gt; と
&lt;includeonly&gt;[[記事_07]]&lt;/includeonly&gt; と [[記事_08]] [[記事_08]]
そして [[存在しない記事ZZZ]]</text></revision>
  </page>
  <page>
    <title>記事_01</title><ns>0</ns><id>1001</id>
    <revision><text xml:space="preserve">相互リンク [[記事_00]]</text></revision>
  </page>
  <page>
    <title>リダイレクト元A</title><ns>0</ns><id>2000</id>
    <redirect title="記事_00" /><revision><text>#REDIRECT [[記事_00]]</text></revision>
  </page>
  <page>
    <title>ノート:記事_02</title><ns>1</ns><id>3000</id>
    <revision><text>[[記事_05]] は無視されるべき</text></revision>
  </page>
  <page>
    <title>記事_09</title><ns>0</ns><id>1009</id>
    <revision><text xml:space="preserve"></text></revision>
  </page>
</mediawiki>
"""


def split_pages(raw: bytes):
    """1 度に全部読んだときのページの列(分割読みの照合の相手)。"""
    return [(m.group(0), m.start()) for m in re.finditer(rb"<page>.*?</page>", raw, re.S)]


def check_quotes():
    """一文の切り出し: 地の文の優先、節、表示名、入れ子の表とテンプレート、長い文。"""
    text = """[[ファイル:a.jpg|thumb|説明の[[湯]]]]
{{Infobox|a={{b|[[湯]]}}}}前の文。麺は{{lang|zh|[[湯|お湯]]}}({{ふりがな}})で'''茹でる'''<ref>[[湯]]</ref>。次の文。
{| class="x"
| [[塩]]
{|
| [[塩]]
|}
|}
== 種類 ==
* [[塩]] - 白い
=== [[味]]の[[話|こと]] ===
; [[味噌]]
「[[味噌]]」と[[塩]]。
[[酢]]は{{閉じない
"""
    got = quotes.quotes(text, {"湯": 1, "塩": 2, "味噌": 3, "酢": 4})
    assert got == {1: ["麺は", "お湯", "で茹でる。", ""], 2: ["「味噌」と", "塩", "。", "味のこと"],
                   3: ["「", "味噌", "」と塩。", "味のこと"]}, got
    b, w, a = quotes.sentence("あ" * 200 + quotes.OPEN + "語" + quotes.CLOSE + "い" * 200 + "。")
    assert (len(b), w, len(a)) == (59, "語", 59) and quotes.sentence("印が無い") is None


def main():
    if os.path.exists(BASE):
        import shutil
        shutil.rmtree(BASE)
    build_fixtures()

    from wu.paths import Dirs
    from wu.dumpio import FILES
    from wu.sqlparse import (build_linktarget_artifacts, build_page_artifacts,
                             build_redirect_artifacts)
    from wu.xmlparse import build_body_edges, iter_pages, normalize_target, _prefix_skipped

    # --- unit checks
    assert normalize_target("lower case".encode()) == b"Lower_case"
    assert normalize_target(b"A__B  C#sec") == b"A_B_C"
    assert normalize_target(b":Category:X") == b"Category:X"
    assert normalize_target(b"#anchor") is None
    assert _prefix_skipped(b"Category:X") and _prefix_skipped(b"en:X")
    assert _prefix_skipped(b"\xe3\x82\xab\xe3\x83\x86\xe3\x82\xb4\xe3\x83\xaa:X")  # カテゴリ:X
    assert not _prefix_skipped(b"CSI:\xe7\xa7\x91\xe5\xad\xa6\xe6\x8d\x9c\xe6\x9f\xbb\xe7\x8f\xad")  # CSI:科学捜査班

    dirs = Dirs(BASE)
    dirs.ensure_core()
    build_page_artifacts(dirs.dump_file(FILES["page"]), dirs.parsed, dirs.meta, chunk_bytes=1 << 20)
    build_linktarget_artifacts(dirs.dump_file(FILES["linktarget"]), dirs.parsed, dirs.meta, chunk_bytes=1 << 20)
    build_redirect_artifacts(dirs.dump_file(FILES["redirect"]), dirs.parsed, dirs.meta, chunk_bytes=1 << 20)

    xml_path = os.path.join(BASE, "dump", "mini-articles.xml.bz2")
    with bz2.open(xml_path, "wb") as f:
        f.write(XML.encode("utf-8"))

    out_bin = os.path.join(dirs.graph, "edges_body_directed.bin")
    ck = os.path.join(dirs.graph, "body_meta.json")
    c = build_body_edges([xml_path], dirs.parsed, out_bin, ck)

    # --- counter assertions
    assert c["pages_seen"] == 5, c
    assert c["ns_nonzero_skipped"] == 1, c
    assert c["redirect_pages_skipped"] == 1, c
    assert c["articles"] == 3, c                     # 記事_00, 記事_01, 記事_09
    assert c["links_prefixed_skipped"] == 2, c       # Category:テスト, en:Article
    assert c["links_self"] == 1, c                   # リダイレクト元A -> 記事_00 == self
    assert c["links_redlink"] == 1, c                # 存在しない記事ZZZ
    assert c["links_dup_within_article"] == 2, c     # 記事_01 alias dup + 記事_08 dup
    assert c["edges_kept"] == 6, c

    E = np.fromfile(out_bin, dtype=np.int32).reshape(-1, 2)
    got = sorted(map(tuple, E.tolist()))
    exp = sorted([(1000, 1001), (1000, 1002), (1000, 1005), (1000, 1006),
                  (1000, 1008), (1001, 1000)])
    assert got == exp, f"edges mismatch:\n got={got}\n exp={exp}"

    # --- strip_refs variant: ref link (記事_06) must disappear
    out_bin2 = os.path.join(dirs.graph, "edges_body_noref.bin")
    ck2 = os.path.join(dirs.graph, "body_meta2.json")
    c2 = build_body_edges([xml_path], dirs.parsed, out_bin2, ck2, strip_refs=True)
    assert c2["edges_kept"] == 5, c2
    E2 = np.fromfile(out_bin2, dtype=np.int32).reshape(-1, 2)
    assert (1000, 1006) not in sorted(map(tuple, E2.tolist()))

    # --- つながりの一文: 転送を解いた行き先で探し、コメント・テンプレート・脚注の中は使わない
    pairs = [(1000, k) for k in range(1001, 1009)] + [(1001, 1000), (1009, 1000)]
    said = quotes.find([xml_path], dirs.parsed, pairs, 1)
    assert set(said) == {(1000, 1001), (1000, 1002), (1000, 1008), (1001, 1000)}, said
    assert said[1001, 1000] == ["相互リンク ", "記事_00", "", ""], said
    check_quotes()

    # --- 分割読み: 短い bz2 をどこで切ってつないでも、担当の範囲がどうでも同じ結果になる
    raw = XML.encode("utf-8")
    pages = [p for p, _ in split_pages(raw)]
    for size in (3, 7, 50, 400):                    # 印「<page>」の途中でも切れる
        parts = [bz2.compress(raw[i:i + size]) for i in range(0, len(raw), size)]
        with open(xml_path, "wb") as f:
            f.write(b"".join(parts))
        total = os.path.getsize(xml_path)
        for span in (17, 100, 1000, total):
            got = [p for a in range(0, total, span)
                   for p in iter_pages(xml_path, a, min(a + span, total))]
            assert got == pages, (size, span, len(got), len(pages))
    half = raw.index(b"<page>", raw.index(b"</page>"))   # 2 ファイルに分かれたダンプ
    two = [os.path.join(BASE, "dump", f"part{k}.xml.bz2") for k in (1, 2)]
    for path, body in zip(two, (raw[:half], raw[half:])):
        with open(path, "wb") as f:
            f.write(b"".join(bz2.compress(body[i:i + 300]) for i in range(0, len(body), 300)))
    out_bin3 = os.path.join(dirs.graph, "edges_body_parts.bin")
    c3 = build_body_edges(two, dirs.parsed, out_bin3, ck2, jobs=2, span=200)
    assert c3 == c, (c3, c)
    assert open(out_bin3, "rb").read() == open(out_bin, "rb").read()
    cut_path = os.path.join(BASE, "dump", "cut.xml.bz2")   # 途中で切れたファイルは黙って通さない
    with open(cut_path, "wb") as f:
        f.write(open(xml_path, "rb").read()[:-20])
    try:
        list(iter_pages(cut_path, 0, os.path.getsize(cut_path)))
        raise AssertionError("切れたファイルを検出していない")
    except EOFError:
        pass

    print("\n*** BODY-LINKS TEST PASSED ***")
    print({k: c[k] for k in ("articles", "links_found", "edges_kept",
                             "links_redlink", "links_prefixed_skipped")})


if __name__ == "__main__":
    main()
