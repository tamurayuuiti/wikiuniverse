"""静的サイト用データ(wu/atlas/site.py)の単体テスト。

乱数で作った中くらいの宇宙(1,500 記事)を小さな小片に分けて書き出し、
  1. 関連記事の選び方が、サーバの計算(query.Atlas)と一致すること。2 歩先の表が、
     リンクを 1 本ずつたどった結果と一致すること
  2. ブラウザ側の読み手(viewer/src/data/site/)が、検索・別名・関連記事・航路で
     サーバと同じ答えを出すこと。星の席の位置が、出版した位置と一致すること。
     解いて配る航路が、その場で探した道と同じ良さであること(Node.js があるときだけ。無ければその旨を表示)
  3. 確認用の配信が、ファイルの一部だけの要求に正しく応えること
を確かめる。数十秒・ネットワーク不要(HTTP は 127.0.0.1 の空きポートのみ)。
"""
import base64
import json
import os
import shutil
import subprocess
import sys
import threading
import urllib.request
from argparse import Namespace
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

import numpy as np  # noqa: E402

from wu.atlas import naming, seats, site  # noqa: E402
from wu.atlas.build import _csr  # noqa: E402
from wu.atlas.kin import Kin  # noqa: E402
from wu.atlas.query import RELATED, Atlas  # noqa: E402
from wu.atlas.serve import make_site_server  # noqa: E402
from wu.paths import Dirs  # noqa: E402
from wu.sqlparse import h64  # noqa: E402

BASE = os.path.join(HERE, "synth_data", "site_fixture")
N, G = 1500, 24
CHECK = Path(ROOT) / "viewer" / "tests" / "site.check.ts"


def write_world():
    """索引(data/atlas/)を直接書く。人気の偏り・銀河内の濃いリンク・行き止まりを含む。"""
    shutil.rmtree(BASE, ignore_errors=True)
    d = Dirs(BASE)
    idx = d.ensure(d.atlas / "index")
    rng = np.random.default_rng(11)
    gal = np.sort(rng.integers(0, G, N))
    fame = rng.pareto(0.9, N) + 0.05
    src = rng.choice(N, 9000, p=(w := rng.pareto(1.5, N) + 0.1) / w.sum())
    dst = rng.choice(N, 9000, p=fame / fame.sum())
    near = rng.random(9000) < 0.6                      # 同じ銀河の中で選び直す
    first = np.searchsorted(gal, np.arange(G + 1))
    g = gal[src]
    dst = np.where(near, first[g] + (rng.random(9000) ** 2 * (first[g + 1] - first[g])).astype(int), dst)
    ok = src != dst
    # 星番号 = 銀河順、銀河内は被リンクの多い順
    indeg = np.bincount(np.unique(src[ok] * N + dst[ok]) % N, minlength=N)
    order = np.lexsort((np.arange(N), -indeg, gal))
    star = np.empty(N, int)
    star[order] = np.arange(N)
    src, dst = star[src[ok]], star[dst[ok]]
    out_ptr, out_idx = _csr(src, dst, N)
    in_ptr, in_idx = _csr(dst, src, N)

    # 短い文字の組み合わせ: 部分一致・前方一致・同じ正規化名が何度も出る
    letters = list("アあいイうカ日本東京Aa1é𠮷") + ["_"]
    seen, titles = set(), []
    while len(titles) < N:
        t = "".join(rng.choice(letters, rng.integers(1, 9))).strip("_")
        if t and "__" not in t and t not in seen:
            seen.add(t)
            titles.append(t)
    for name, col in (("titles", titles), ("norm", [naming.normalize(t) for t in titles])):
        enc = [t.encode("utf-8") for t in col]
        off = np.zeros(N + 1, np.int64)
        np.cumsum([len(x) + 1 for x in enc], out=off[1:])
        (idx / f"{name}.txt").write_bytes(b"\n".join(enc) + b"\n")
        np.save(idx / f"{name}_off.npy", off)
    alias = {t: i for i, t in enumerate(titles)}
    for k in range(400):
        alias.setdefault(f"別名{k}", int(rng.integers(N)))
    h = np.array([h64(t.encode()) for t in alias], np.uint64)
    o = np.argsort(h)
    cross = rng.random(N) < 0.03
    for name, arr in (("alias_hash", h[o]),
                      ("alias_star", np.array(list(alias.values()), np.int32)[o]),
                      ("out_ptr", out_ptr), ("out_idx", out_idx),
                      ("in_ptr", in_ptr), ("in_idx", in_idx),
                      ("galaxy", gal.astype(np.int32)), ("crossroad", cross),
                      ("pickable", np.ones(N, bool))):
        np.save(idx / f"{name}.npy", arr)
    deg = np.diff(in_ptr)
    mag = np.rint(255 * np.log2(1 + deg) / np.log2(2 + deg.max())).astype(np.uint8)
    kind = ["medium" if g % 5 == 0 else "galaxy" for g in range(G)]
    made = [seats.assign(rng.normal(size=(int(e - s), 3)), g, kind[g] == "medium")
            for g, (s, e) in enumerate(zip(first, first[1:]))]
    np.save(idx / "seat.npy", np.concatenate([of for _, of, _ in made]))
    (idx / "forms.bin").write_bytes(seats.encode_forms([form for form, _, _ in made]))
    pos = np.rint(np.concatenate([seat[of] for _, of, seat in made]) * 32767).astype("<i2")
    (d.atlas / "stars.bin").write_bytes(
        b"WUA1" + np.uint32(N).tobytes() + pos.tobytes() + mag.tobytes())
    U = {"meta": {"schema_version": 1, "generated_at": "t", "n_articles": N,
                  "n_links": len(out_idx)},
         "fields": [{"key": "x", "name": "x", "color": "#fff"}],
         "macros": [{"id": m, "field": 0} for m in range(5)],
         "galaxies": [{"macro": g % 5, "start": int(first[g]), "n": int(first[g + 1] - first[g]),
                       "kind": kind[g]}
                      for g in range(G)]}
    (d.atlas / "universe.json").write_text(json.dumps(U), "utf-8")
    return d


def answers(at, titles):
    """サーバの答え。検索は、題名の一部・前方・全体・別名・1 文字・無い言葉。"""
    rng = np.random.default_rng(2)
    words = ["あ", "a", "1", "日本", "東京", "ああ", "aあ", "𠮷", "é", "別名7", "別名", "無い", "日本東京"]
    for t in rng.choice(titles, 60).tolist():
        i = int(rng.integers(len(t)))
        words += [t, t[:2], t[i:i + 2], t.lower()]
    words = [w for w in dict.fromkeys(words) if naming.normalize(w)]
    pairs = [(int(a), int(b)) for a, b in rng.integers(0, N, (160, 2)) if a != b]
    # 行き先が交差点(2 歩先の表に載らない記事)
    cross = np.flatnonzero(at.cross & (at.indeg > 0))
    starts = np.flatnonzero((at.indeg >= site.TWO_IN) & (at.outdeg >= site.TWO_OUT) & ~at.cross)
    pairs += [(int(rng.choice(starts)), int(b)) for b in rng.choice(cross, 40)]
    return {
        "forms": forms(),
        "stars": np.fromfile(Dirs(BASE).atlas / "stars.bin", "<i2", 3 * N, offset=8).tolist(),
        "search": [[w, at.search(w, 8)] for w in words],
        "lookup": [[w, at.alias(w)] for w in words],
        "titles": [[g, at.titles(g)] for g in range(G)],
        "article": [at.article(i) for i in rng.choice(N, 150, replace=False).tolist()],
        "routes": [[a, b, at.routes(a, b)] for a, b in pairs],
    }


def check_related(at):
    """書き出しに使うまとめ計算が、1 件ずつの計算と同じ記事を選ぶ。"""
    num, got, score, *_ = Kin(at, 2).solve(0, N)
    for i in range(N):
        rel = at.related(i, 60)                # 続きまで求め、点数で確かめる
        want = [r["id"] for r in rel[:RELATED]]
        mine = got[i, :num[i]].tolist()
        assert len(set(mine)) == len(mine) == len(want), (i, mine, want)
        # 選んだ記事が違ってよいのは、最後の 1 件と同点(表示の桁で)の場合だけ
        known = {r["id"]: r["score"] for r in rel}
        for k, x in enumerate(mine):
            assert abs(score[i, k] / score[i, 0] - rel[k]["score"]) < 0.0011, (i, mine, want)
        for x in set(mine) ^ set(want):
            assert abs(known[x] - rel[len(want) - 1]["score"]) < 0.0011, (i, x, mine, want)


def check_two(d, at):
    """2 歩先の表が、1 本ずつたどった結果と一致する。"""
    site._init_two(d.atlas)
    weight = np.log2(4.0 + at.indeg)
    for a in range(0, N, 7):
        want = {}
        for u in at.outs(a):
            for v in at.outs(int(u)) if not at.cross[u] else []:
                if v != a and not at.cross[v]:
                    want[int(v)] = min(want.get(int(v), 99.0), weight[u])
        ids, low = site.two_steps(a)
        assert ids.tolist() == sorted(want), a
        for v, k in zip(ids.tolist(), low.tolist()):
            assert k == min(int(want[v] // site.TWO_STEP), site.TWO_LEVELS - 1), (a, v)
    site._W.clear()


def forms():
    """形の種類と大きさをひととおり。席の位置を、画面側の計算と比べる。"""
    rng = np.random.default_rng(3)
    size = [900, 700, 300, 299, 120, 60, 9, 2, 1, 0]
    medium = [False, True, False, False, False, True, False, False, False, False]
    made = [seats.assign(rng.normal(size=(n, 3)) * [1, 0.7, 0.3], g, m)
            for g, (n, m) in enumerate(zip(size, medium))]
    for (form, of, seat), n in zip(made, size):
        assert sorted(of.tolist()) == list(range(n)) and np.linalg.norm(seat, axis=1).max(initial=0) <= 1
    b = seats.encode_forms([m[0] for m in made])
    for (form, *_), back in zip(made, seats.decode_forms(b, size, medium)):
        assert form.disk == back.disk
        for x, y in ((form.quat, back.quat), (form.table, back.table)):
            assert np.array_equal(x, y) if x is not None else y is None
    return {"b": base64.b64encode(b).decode(),
            "galaxies": [{"n": n, "kind": "medium" if m else "galaxy"} for n, m in zip(size, medium)],
            "seats": [np.rint(seat * 32767).astype(int).ravel().tolist() for _, _, seat in made]}


def check_http():
    srv = make_site_server(BASE, "127.0.0.1", 0)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        head = json.loads((Dirs(BASE).site / "site.json").read_text("utf-8"))
        name = f"d/{head['version']}/out.0.bin"
        raw = (Dirs(BASE).site / name).read_bytes()
        url = f"http://127.0.0.1:{srv.server_address[1]}/{name}"
        with urllib.request.urlopen(url, timeout=10) as r:
            assert r.status == 200 and r.read() == raw
        q = urllib.request.Request(url, headers={"Range": "bytes=10-29"})
        with urllib.request.urlopen(q, timeout=10) as r:
            assert r.status == 206 and r.read() == raw[10:30]
            assert r.headers["Content-Range"] == f"bytes 10-29/{len(raw)}"
    finally:
        srv.shutdown()
        srv.server_close()


def main():
    d = write_world()
    at = Atlas(d.atlas)
    check_related(at)
    check_two(d, at)
    site.TWO_IN, site.TWO_OUT = 3, 5      # 小さな宇宙でも、2 歩先の表を持つ記事を作る
    site.TRIPS = 60
    assert site._quotes(d, [], 1, print) == {}       # 本文のダンプが無ければ、付けずに進む
    site._quotes = lambda dirs, trips, jobs, log: {
        (a, b): [f"{a}から", str(b), "へ。", "節"] for t in trips for a, b in site._legs(t[0])}
    site.FIRST = 400                      # 席順が後から届く星も作る
    args = Namespace(base=BASE, jobs=2, force=False, piece=60, block=40)
    site.main(args)
    head = d.site / "site.json"
    made = head.stat().st_mtime_ns
    site.main(args)                       # 公開面が同じなら作り直さない
    assert head.stat().st_mtime_ns == made
    H = json.loads(head.read_text("utf-8"))
    assert "dump_date" not in H           # 元のダンプの記録が無い
    d.ensure(d.parsed)
    d.meta.write_text('{"dump_date": "2026-01-02"}', "utf-8")
    site.main(args)                       # 日付だけを書き足し、データは作り直さない
    assert json.loads(head.read_text("utf-8")) == {**H, "dump_date": "2026-01-02"}
    for name, files in H["shelves"].items():
        for k, size in enumerate(files):
            assert (d.site / "d" / H["version"] / f"{name}.{k}.bin").stat().st_size == size
    check_http()

    ans = Path(BASE) / "answers.json"
    titles = [at.raw_title(i) for i in range(N)]
    ans.write_text(json.dumps(answers(at, titles), ensure_ascii=False), "utf-8")
    if shutil.which("node"):
        subprocess.run(["node", str(CHECK), str(d.site), str(ans)], check=True)
    else:
        print("Node.js が無いため、ブラウザ側の読み手との照合は省きました")
    print("*** SITE TEST PASSED ***")


if __name__ == "__main__":
    main()
