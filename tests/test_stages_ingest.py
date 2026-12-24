"""前段ステージ(parse/edges/stats/categories)のランナー経由契約テスト。

チェーン: 合成ダンプ fixture(test_synthetic.build_fixtures)→ runner.plan/execute
→ 成果物の実体・内容・resume(skip)・manifest・パラメータ流通・fail-fast 案内を検証。
ネットワーク不要(download は、手元に立てた偽の配布元から取得する)。数秒。
"""
import hashlib
import json
import os
import shutil
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402

from fixture import BASE, build_fixtures  # noqa: E402

import wu.stages  # noqa: E402,F401  (ステージ登録)
from wu.dumpio import FILES, read_json, write_json  # noqa: E402
from wu.paths import Dirs  # noqa: E402
from wu.pipeline import artifacts, config as pcfg, runner  # noqa: E402
from wu.pipeline.stage import get  # noqa: E402


def check_download():
    """取得: 揃った最新の日付を選ぶ・続きから・ハッシュ照合・日付を混ぜない。"""
    from wu import dumpio
    big = bytes(range(256)) * 9000
    new, old = "20990201", "20990101"
    web, asked = {}, []

    def release(d, body, status="done"):
        def ent(name, data):
            web[f"/{d}/{name}"] = data
            return {name: {"size": len(data), "sha1": hashlib.sha1(data).hexdigest()}}
        part = f"jawiki-{d}-pages-articles-multistream"
        web[f"/{d}/dumpstatus.json"] = json.dumps({"jobs": {
            "pagetable": {"status": "done", "files": ent(f"jawiki-{d}-page.sql.gz", body)},
            "articlesmultistreamdump": {"status": status, "files": {
                **ent(f"{part}10.xml-p900p9999.bz2", b"b" + body),
                **ent(f"{part}2.xml-p30p{d[4:6]}00.bz2", b"a" + body),
                **ent(f"{part}-index2.txt-p30p{d[4:6]}00.bz2", b"index")}}}}).encode()
    release(old, big)
    release(new, b"n" + big, status="in-progress")
    web["/"] = f'<a href="{old}/">x</a><a href="{new}/">x</a><a href="latest/">x</a>'.encode()

    class Fake(BaseHTTPRequestHandler):
        def do_GET(self):
            data, at = web.get(self.path), 0
            if data is None:
                return self.send_error(404)
            if r := self.headers.get("Range"):
                at = int(r[6:-1])
            asked.append((self.path.rsplit("/", 1)[1], at))
            self.send_response(206 if at else 200)
            self.end_headers()
            self.wfile.write(data[at:])

        def log_message(self, *_a):
            pass
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    host, dumpio.DUMP_HOST = dumpio.DUMP_HOST, f"http://127.0.0.1:{srv.server_port}/"
    quiet = {"log": lambda *_a: None}
    d = tempfile.mkdtemp(prefix="wu_dump_")
    page = os.path.join(d, "jawiki-latest-page.sql.gz")

    def fails(word, *a, **k):
        try:
            dumpio.download_all(*a, **k, **quiet)
        except RuntimeError as e:
            assert word in str(e), e
        else:
            raise AssertionError("エラーになるはず: " + word)
    try:
        with open(f"{page}.{old}.part", "wb") as f:     # 途中まで取得した続き
            f.write(big[:1000])
        assert dumpio.download_all(["page", "articles"], d, **quiet) == old
        assert (f"jawiki-{old}-page.sql.gz", 1000) in asked, asked
        assert open(page, "rb").read() == big and dumpio.dump_date(d) == "2099-01-01"
        got = dumpio.dump_files(d, "articles")          # 索引を除き、記事の範囲順
        assert [open(p, "rb").read()[:1] for p in got] == [b"a", b"b"], got
        asked.clear()
        dumpio.download_all(["page", "articles"], d, **quiet)   # 新しい日付が揃うまでは取得済みで足りる
        assert [n for n, _ in asked if "page" in n] == [], asked

        release(new, b"n" + big)
        fails("日付が違います", ["page"], d)              # 一部だけを新しい日付にしない
        assert open(page, "rb").read() == big
        assert dumpio.download_all(["page", "articles"], d, **quiet) == new
        assert open(page, "rb").read() == b"n" + big
        assert len([f for f in os.listdir(d) if "articles" in f]) == 2   # 範囲の変わった分は消える

        e = tempfile.mkdtemp(prefix="wu_dump_")
        with open(os.path.join(e, dumpio.FILES["redirect"]), "wb") as f:
            f.write(b"?")
        fails("日付の記録", ["page"], e)
        web[f"/{new}/jawiki-{new}-page.sql.gz"] = b"x" + big    # 記録と違う中身
        nap, dumpio.time.sleep = dumpio.time.sleep, lambda _s: None
        try:
            fails("一致しません", ["page"], tempfile.mkdtemp(prefix="wu_dump_"))
        finally:
            dumpio.time.sleep = nap
    finally:
        dumpio.DUMP_HOST = host
        srv.shutdown()
        srv.server_close()


def check_edges_rebuild(dirs, shared):
    """edges: --force は最初から作り直す。force なしは、完了なら何もせず、途中なら続きから。"""
    from wu import buildedges as be
    with open(dirs.edges_bin, "rb") as f:
        good = f.read()
    args = (dirs.dump_file(FILES["pagelinks"]), dirs.parsed, dirs.edges_bin,
            dirs.edges_ckpt)

    def content():
        with open(dirs.edges_bin, "rb") as f:
            return f.read()

    def put(data, ckpt):
        with open(dirs.edges_bin, "wb") as f:
            f.write(data)
        write_json(dirs.edges_ckpt, ckpt)

    def force_run(label):
        ent = runner.plan([get("edges")], dirs, pcfg.EMPTY, shared, force=True)
        assert runner.execute(ent, dirs, pcfg.EMPTY, shared, label) == 0
        assert read_json(dirs.edges_ckpt)["state"] == "done"

    # 途中のチェックポイントを集める(塊ごとに書かせる)
    done, saved = read_json(dirs.edges_ckpt), []
    assert done["state"] == "done", done
    os.remove(dirs.edges_ckpt)
    write, be.write_json = be.write_json, lambda _p, o: saved.append(json.loads(json.dumps(o)))
    try:
        be.build_edges(*args, chunk_bytes=200, log_every=-1.0)
    finally:
        be.write_json = write
    assert content() == good
    mid = [c for c in saved if c["state"] == "running" and 0 < c["counters"]["kept"] < 64][1]
    kept = mid["counters"]["kept"] * 8

    old = b"\x07" * 80                              # 前の入力から作った古い中身
    put(old, done)
    be.build_edges(*args)
    assert content() == old, "完了済みは、force なしでは作り直さない"
    force_run("edges-force-done")
    assert content() == good, "--force で作り直されていない"

    put(good[:kept] + b"\x07" * 24, mid)
    assert be.build_edges(*args) == done["counters"]
    assert content() == good, "途中からの再開で中身が変わった"
    put(b"\x07" * kept, mid)                        # 続きから進むと、古い先頭が残る
    be.build_edges(*args)
    assert content() == b"\x07" * kept + good[kept:], "force なしは続きから進む"
    put(b"\x07" * kept, mid)
    force_run("edges-force-running")
    assert content() == good, "--force は途中の続きを使わない"

    # 作り直しの途中で止まったとき、前回の「完了」の記録が残らない
    put(good, done)
    parse, be._parse_rows = be._parse_rows, lambda _c: 1 / 0
    try:
        ent = runner.plan([get("edges")], dirs, pcfg.EMPTY, shared, force=True)
        assert runner.execute(ent, dirs, pcfg.EMPTY, shared, "edges-force-stop") == 1
    finally:
        be._parse_rows = parse
    assert not os.path.exists(dirs.edges_ckpt), "壊れた中身が完了扱いになる"
    force_run("edges-force-again")
    assert content() == good


def main():
    check_download()
    if os.path.exists(BASE):
        shutil.rmtree(BASE)
    build_fixtures()
    dirs = Dirs(BASE)
    shared = {"run": "r_x", "galaxy_tag": "res1_s", "macro_tag": "res1",
              "tag": "res1_s"}

    # ---- 1) 前段チェーンを runner で実行(parse → edges → stats → categories)
    names = ("parse", "edges", "stats", "categories")
    stages = [get(n) for n in names]
    ent = runner.plan(stages, dirs, pcfg.EMPTY, shared)
    assert [e["status"] for e in ent] == ["run"] * 4, \
        [e["status"] for e in ent]
    rc = runner.execute(ent, dirs, pcfg.EMPTY, shared, "ingest")
    assert rc == 0, rc

    # 成果物の実体と内容(fixture は 60 記事 / 64 有向エッジ / catlinks 5 対)
    assert os.path.exists(dirs.articles) and os.path.exists(dirs.article_ids)
    assert len(np.load(dirs.article_ids)) == 60
    assert os.path.getsize(dirs.edges_bin) == 64 * 8
    assert len(np.load(dirs.indeg)) == 60
    st = json.load(open(dirs.full_stats, encoding="utf-8"))
    assert isinstance(st, dict) and st
    cats = os.path.join(str(dirs.graph), "categories.parquet")
    assert os.path.exists(cats)
    assert os.path.exists(os.path.join(str(dirs.graph),
                                       "article_categories.bin"))
    meta = json.load(open(dirs.meta, encoding="utf-8"))
    assert meta.get("dump_date") and "files" in meta

    # ---- 2) resume 意味論: 再 plan は全て skip、manifest も記録済み
    ent2 = runner.plan(stages, dirs, pcfg.EMPTY, shared)
    assert [e["status"] for e in ent2] == ["skip"] * 4
    assert any(f.endswith("_ingest.json") for f in os.listdir(dirs.manifests))
    # download はダンプ fixture が揃っているので skip(= 手動取得済みの尊重)
    ent_d = runner.plan([get("download")], dirs, pcfg.EMPTY, shared)
    assert ent_d[0]["status"] == "skip", ent_d[0]["status"]

    check_edges_rebuild(dirs, shared)

    # ---- 3) パラメータ流通: --set 相当で parse.dump_date を上書きして再実行
    cfg = pcfg.apply_overrides(pcfg.EMPTY, ["parse.dump_date=2099-01-01"])
    ent3 = runner.plan([get("parse")], dirs, cfg, shared, force=True)
    assert ent3[0]["params"]["dump_date"] == "2099-01-01"
    assert runner.execute(ent3, dirs, cfg, shared, "parse-date") == 0
    meta = json.load(open(dirs.meta, encoding="utf-8"))
    assert meta["dump_date"] == "2099-01-01", meta["dump_date"]

    # ---- 4) fail-fast 案内: 空 base で edges → 生成元ステージ名を指す
    import tempfile
    tmp2 = tempfile.mkdtemp(prefix="wu_ingest_ff_")
    ent4 = runner.plan([get("edges")], Dirs(tmp2), pcfg.EMPTY, shared)
    assert ent4[0]["status"] == "missing-input"
    msg = runner._missing_message(ent4[0], Dirs(tmp2))
    assert "parse" in msg and "download" in msg, msg
    rc = runner.execute(ent4, Dirs(tmp2), pcfg.EMPTY, shared, "ff")
    assert rc == 2

    # ---- 5) body_edges: XML 不在の fail-fast(例外型)と出力名の templating
    be = get("body_edges")
    assert be.group == "optional"
    p = artifacts.resolve("graph.edges_body", dirs, {"out_name": "eb_test.bin"})
    assert p.name == "eb_test.bin"
    ent5 = runner.plan([be], dirs, pcfg.EMPTY, shared)
    assert ent5[0]["status"] == "run"  # ns0_hashes はある(XML は実行時チェック)
    rc = runner.execute(ent5, dirs, pcfg.EMPTY, shared, "body-fail")
    assert rc == 1  # FileNotFoundError → failed 記録(SystemExit で殺さない)
    mans = [f for f in os.listdir(dirs.manifests) if f.endswith("_body-fail.json")]
    man = json.load(open(os.path.join(str(dirs.manifests), mans[0]),
                         encoding="utf-8"))
    assert man["stages"][0]["status"] == "failed"
    assert "FileNotFoundError" in man["stages"][0]["error"]

    print("\n*** INGEST STAGES TEST PASSED ***")
    print(f"stages={len(runner.expand_targets(['all']))} canonical: "
          f"{[s.name for s in runner.expand_targets(['all'])]}")


if __name__ == "__main__":
    main()
