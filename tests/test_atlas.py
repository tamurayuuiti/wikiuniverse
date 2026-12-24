"""アトラス(公開面)の単体テスト: 出版 → 検索・関連・航路 → HTTP 配信。

手で追える小さな宇宙(3 銀河・26 記事)を直書きし、答えが分かっている問いを投げる。
あわせて銀河団の配置(macro_affinity)と、名前・形の規則も検証する。
数秒・ネットワーク不要(HTTP は 127.0.0.1 の空きポートのみ)。
"""
import json
import os
import shutil
import sys
import threading
import urllib.error
import urllib.request
from argparse import Namespace

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

import numpy as np  # noqa: E402
import pyarrow as pa  # noqa: E402
import pyarrow.parquet as pq  # noqa: E402

from wu.atlas import build, naming, shape  # noqa: E402
from wu.atlas.query import Atlas  # noqa: E402
from wu.atlas.serve import make_server  # noqa: E402
from wu.audit.atlas import check  # noqa: E402
from wu.layout import macro_affinity  # noqa: E402
from wu.paths import Dirs  # noqa: E402
from wu.sqlparse import h64  # noqa: E402

BASE = os.path.join(HERE, "synth_data", "atlas_fixture")
RUN = "r_atlas"

# 銀河ごとの記事。page_id は 10 おき(compact idx との取り違えを検出するため)。
WORLD = [
    ["ラーメン", "醤油ラーメン", "味噌ラーメン", "中華麺", "チャーシュー", "鳴門巻き",
     "メンマ", "スープ_(料理)", "小麦"],
    ["量子力学", "電子", "光子", "シュレーディンガー方程式", "波動関数", "原子",
     "物理学者", "Quantum_dot"],
    ["札幌市", "北海道", "旭川市", "小樽市", "函館市", "石狩川", "2024年", "北海道の市町村一覧",
     "孤島"],
]
LINKS = {
    "ラーメン": ["醤油ラーメン", "味噌ラーメン", "中華麺", "チャーシュー", "札幌市", "2024年"],
    "醤油ラーメン": ["ラーメン", "中華麺", "チャーシュー", "鳴門巻き", "メンマ"],
    "味噌ラーメン": ["ラーメン", "中華麺", "チャーシュー", "札幌市", "メンマ"],
    "中華麺": ["ラーメン", "小麦"],
    "チャーシュー": ["ラーメン"],
    "量子力学": ["電子", "光子", "シュレーディンガー方程式", "波動関数", "原子", "2024年"],
    "電子": ["量子力学", "原子"],
    "光子": ["量子力学"],
    "物理学者": ["量子力学"],
    "札幌市": ["北海道", "旭川市", "小樽市", "2024年", "物理学者"],
    "旭川市": ["北海道", "石狩川"],
    "北海道": ["札幌市", "函館市", "2024年"],
    "2024年": ["量子力学", "札幌市"],   # 近道だが、交差点なので航路では避ける
}
ALIASES = {"らあめん屋": "ラーメン", "支那そば": "ラーメン"}


def write_world():
    shutil.rmtree(BASE, ignore_errors=True)
    d = Dirs(BASE)
    for p in (d.parsed, d.graph, d.community_full, d.final, d.layout_run(RUN)):
        os.makedirs(p, exist_ok=True)
    titles = [t for g in WORLD for t in g]
    memb = np.array([k for k, g in enumerate(WORLD) for _ in g], np.int32)
    # 銀河と page_id の順を混ぜる
    mix = np.random.default_rng(3).permutation(len(titles))
    titles = [titles[i] for i in mix]
    memb = memb[mix]
    ids = np.arange(len(titles), dtype=np.int64) * 10 + 7
    pid = dict(zip(titles, ids.tolist()))
    np.save(d.article_ids, ids)
    pq.write_table(pa.table({"page_id": ids, "title": titles}), d.parsed / "articles.parquet")
    rd = {n: 5000 + k for k, n in enumerate(ALIASES)}
    h = np.array([h64(t.encode()) for t in list(pid) + list(rd)], np.uint64)
    hp = np.array(list(pid.values()) + list(rd.values()), np.int64)
    o = np.argsort(h)
    np.savez(d.parsed / "ns0_all_hashes.npz", hashes=h[o], page_ids=hp[o])
    np.savez(d.parsed / "rd_map.npz", rd_from=np.array(list(rd.values())),
             rd_final=np.array([pid[ALIASES[n]] for n in rd]))
    E = [(pid[a], pid[b]) for a, bs in LINKS.items() for b in bs]
    E += [E[0], (E[0][0], 999_999), (pid["ラーメン"], pid["ラーメン"])]   # 重複・記事外・自己
    np.array(E, np.int32).tofile(d.graph / "edges_body_directed.bin")
    np.save(d.community_full / "membership_t.npy", memb)

    G = len(WORLD)
    C = np.array([[0, 0, 0], [40, 0, 0], [0, 40, 0]], float)
    lay = d.layout_run(RUN)
    rng = np.random.default_rng(1)
    P = C[memb] + rng.normal(size=(len(ids), 3))
    pq.write_table(pa.table({"page_id": ids, "galaxy_id": memb, "x": P[:, 0], "y": P[:, 1],
                             "z": P[:, 2]}), lay / "article_positions.parquet")
    pq.write_table(pa.table({"galaxy_id": range(G), "macro_id": [0, 0, 1], "x": C[:, 0],
                             "y": C[:, 1], "z": C[:, 2], "radius": [5.0] * G}),
                   lay / "galaxy_positions.parquet")
    pq.write_table(pa.table({"macro_id": [0, 1], "x": [20.0, 0.0], "y": [0.0, 40.0],
                             "z": [0.0, 0.0], "radius": [30.0, 8.0]}),
                   lay / "macro_positions.parquet")
    pq.write_table(pa.table({
        "galaxy_id": range(G), "macro_id": [0, 0, 1], "n_articles": [len(g) for g in WORLD],
        "name": ["食文化", "食文化", "2024年等"], "name_source": ["category", "category", "rep"],
        "rep_titles": ["ラーメン, 中華麺", "量子力学, 電子", "2024年, 札幌市, 北海道"],
        "display_class": ["galaxy", "galaxy", "medium"], "top_neighbors": ["2:3", "2:1", "0:3,1:1"],
    }), d.final / "galaxies.parquet")
    pq.write_table(pa.table({"macro_id": [0, 1], "n_articles": [17, 9], "is_dust": [False, False],
                             "rep_titles": ["ラーメン, 量子力学", "北海道"]}),
                   d.final / "macros.parquet")
    return d


def check_build(d):
    build.main(Namespace(base=BASE, run=RUN, galaxy_tag="t", links="auto"))
    assert check(d.atlas) == [], check(d.atlas)
    with open(d.atlas / "universe.json", encoding="utf-8") as f:
        u = json.load(f)
    assert u["meta"]["link_source"] == "body"
    assert u["meta"]["n_links"] == sum(map(len, LINKS.values()))   # 重複・記事外・自己は除く
    # 同名の銀河は代表記事で区別し、読めない機械的な名前は代表記事に置き換える
    names = [g["label"] for g in u["galaxies"]]
    assert len(set(names)) == 3 and names[0] == "食文化(ラーメン)", names
    assert "等" not in names[2], names
    # 代表記事に交差点(年・一覧)は出ない
    reps = [t for g in u["galaxies"] for _, t in g["reps"]]
    assert "2024年" not in reps and "札幌市" in reps, reps

    # 監査は壊れた公開面を見つける
    raw = (d.atlas / "stars.bin").read_bytes()
    (d.atlas / "stars.bin").write_bytes(raw[:-1])
    assert check(d.atlas) != []
    (d.atlas / "stars.bin").write_bytes(raw)


def check_query(at):
    def find(t):
        i = at.alias(t)
        assert i is not None, t
        return i
    # 番号の往復(タイトル・所属・リンク)
    where = {t.replace("_", " "): k for k, g in enumerate(WORLD) for t in g}
    for i in range(at.n):
        assert at.galaxy[i] == where[at.title(i)], at.title(i)
        want = {t.replace("_", " ") for t in LINKS.get(at.raw_title(i), [])}
        assert {at.title(j) for j in at.outs(i)} == want
    assert at.titles(0)[0] == "ラーメン"          # 銀河内は有名な順
    # 検索: 完全一致・別名・かな・大文字小文字・部分一致・空・記号
    assert at.search("ラーメン")[0]["title"] == "ラーメン"
    assert at.search("らーめん")[0]["title"] == "ラーメン"
    hit = at.search("支那そば")[0]
    assert (hit["title"], hit["via"]) == ("ラーメン", "支那そば")
    assert at.search("quantum DOT")[0]["title"] == "Quantum dot"
    assert [h["title"] for h in at.search("味噌")] == ["味噌ラーメン"]
    assert at.search("スープ (料理)")[0]["title"] == "スープ (料理)"
    assert at.search("  ") == [] and at.search("(((") == [] and at.search("存在しない") == []
    ids = [h["id"] for h in at.search("ラ", 50)]
    assert len(ids) == len(set(ids)) >= 1

    # 関連: 同じ話題が先に来る。自分自身と交差点は出ない
    a = at.article(find("醤油ラーメン"))
    rel = [r["title"] for r in a["related"]]
    assert set(rel[:3]) <= {"ラーメン", "味噌ラーメン", "中華麺", "チャーシュー"}, rel
    assert "醤油ラーメン" not in rel and "2024年" not in rel, rel
    miso = next(r for r in a["related"] if r["title"] == "味噌ラーメン")
    assert miso["link"] == "none", miso
    common = set(LINKS["醤油ラーメン"]) & set(LINKS["味噌ラーメン"])
    assert miso["shared"] and set(miso["shared"]) <= common, miso
    assert next(r for r in a["related"] if r["title"] == "ラーメン")["link"] == "both"
    n = len(a["related"])
    assert all(0 <= x < y < n for x, y in a["web"]), a["web"]
    lone = at.article(find("孤島"))
    assert lone["related"] == [] and lone["links"] == []

    # 航路: どの選択肢も実在するリンクだけを通り、交差点(2024年)の近道を避ける
    r = at.routes(find("ラーメン"), find("量子力学"))
    paths = [[s["title"] for s in o["stops"]] for o in r]
    assert r[0]["key"] == "short", r[0]
    assert paths[0] == ["ラーメン", "札幌市", "物理学者", "量子力学"], paths
    assert len({tuple(p) for p in paths}) == len(paths), paths
    for p in paths:
        assert len(set(p)) == len(p) and "2024年" not in p, p
        for x, y in zip(p, p[1:]):
            assert y in LINKS[x], (x, y)
    s = r[0]["stops"][0]
    assert s["out"] == 6 and len(s["links"]) == 5, s   # 行き先に交差点は出さない
    # 直接つながる 2 記事にも、直接でない別の道を出す
    keys = {o["key"]: [s["title"] for s in o["stops"]]
            for o in at.routes(find("ラーメン"), find("中華麺"))}
    assert keys["short"] == ["ラーメン", "中華麺"], keys
    assert len(keys["alt1"]) == 3 and keys["alt1"][1] in ("醤油ラーメン", "味噌ラーメン"), keys
    # 交差点を通るしかなければ通る / 道が無ければ空
    r = at.routes(find("北海道"), find("光子"))
    assert r[0]["stops"][-1]["title"] == "光子"
    assert at.routes(find("ラーメン"), find("孤島")) == []
    assert len({p["id"] for p in at.picks(5, seed=1)}) == 5


def check_http():
    srv = make_server(BASE, "127.0.0.1", 0)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    root = f"http://127.0.0.1:{srv.server_address[1]}"

    def get(path):
        try:
            with urllib.request.urlopen(root + path, timeout=10) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()
    try:
        code, body = get("/atlas/universe.json")
        assert code == 200 and json.loads(body)["meta"]["n_articles"] == 26
        assert get("/atlas/stars.bin")[0] == 200
        # 索引や外のファイルは配らない
        for bad in ("/atlas/index/titles.txt", "/atlas/../parsed/articles.parquet",
                    "/atlas/%2e%2e/final/galaxies.parquet", "/../README.md",
                    "/..%2f..%2fREADME.md", "/..%5c..%5cREADME.md", "/api/none"):
            assert get(bad)[0] == 404, bad
        code, body = get("/api/search?q=%E5%91%B3%E5%99%8C")
        assert code == 200 and json.loads(body)[0]["title"] == "味噌ラーメン"
        assert get("/api/article?id=0")[0] == 200
        assert get("/api/article?id=9999")[0] == 404
        assert get("/api/article?id=abc")[0] == 400
        assert get("/api/article")[0] == 400
        assert get("/api/titles?galaxy=-1")[0] == 404
        assert get("/api/lookup?title=nope")[0] == 404
        assert len(json.loads(get("/api/picks?n=3")[1])) == 3
        assert json.loads(get("/api/brief?id=0")[1])["id"] == 0
        assert get("/api/brief?id=9999")[0] == 404
        assert get("/api/routes?from=1&to=1")[0] == 400
    finally:
        srv.shutdown()
        srv.server_close()


def check_rules():
    for t in ("2024年", "5月3日", "日本の鉄道駅一覧", "ISBN"):
        assert naming.is_crossroad(t), t
    for t in ("ラーメン", "量子力学", "一覧性", "天文学"):
        assert not naming.is_crossroad(t), t
    assert naming.normalize("ﾃﾞｰﾀ ベース") == naming.normalize("データベース")
    # 銀河団の設定: 目印の記事で、番号の変わった銀河団へ結びつく
    fields, known = naming.load_fields()
    assert all(0 <= ent["field"] < len(fields) - 1 and ent["anchors"] for ent in known)
    assert len({ent["label"] for ent in known}) == len(known)
    known = [{"label": "山", "field": 0, "size": 50, "anchors": ["a", "b", "c", "d", "e"]},
             {"label": "海", "field": 1, "size": 30, "anchors": ["f", "g", "h"]},
             {"label": "空", "field": 1, "size": 9, "anchors": ["消えた記事"]}]
    where = {"a": 7, "b": 7, "c": 7, "d": 2, "e": 2, "f": 5, "g": 5, "h": 7}
    label, field = naming.place_macros(known, where)
    assert label == {7: "山", 5: "海"}, label       # 分かれた 2 には同じ名前を付けない
    assert field == {7: 0, 2: 0, 5: 1}, field
    # 大きな銀河団に吸収された小さな銀河団は、目印が揃っていても全体の名前にならない
    small = {"label": "池", "field": 1, "size": 6, "anchors": ["p", "q", "r", "s"]}
    label, field = naming.place_macros([*known, small],
                                       {"a": 7, "b": 7, **dict.fromkeys("pqrs", 7)})
    assert (label, field) == ({7: "山"}, {7: 0}), (label, field)
    assert naming.place_macros(known, {}) == ({}, {})
    # 形づくり: 球に収まり、決定的で、近傍をある程度保つ
    P = np.random.default_rng(0).normal(size=(900, 3)) * 0.3
    P /= np.maximum(1, np.linalg.norm(P, axis=1))[:, None]
    for diffuse in (False, True):
        Q = shape.shape(P, 5, diffuse=diffuse)
        assert np.linalg.norm(Q, axis=1).max() <= 1.0001
        assert np.array_equal(Q, shape.shape(P, 5, diffuse=diffuse))
        assert shape.neighbour_recall(P, Q) > 0.15
    for n in (1, 2, 5, 40):
        assert np.isfinite(shape.shape(P[:n], 1, diffuse=False)).all()


def check_affinity():
    # 2 組の仲良し(0-1-2 と 3-4-5)を、巨大だが誰とも等しく縁のある 6 と一緒に置く
    e, w = [], []
    for i in range(7):
        for j in range(i + 1, 7):
            e.append((i, j))
            w.append(4000 if 6 in (i, j) else 2000 if i // 3 == j // 3 else 100)
    aff = macro_affinity.affinity(7, np.array(e), np.array(w, float))
    r = np.array([10, 10, 10, 10, 10, 10, 40.0])
    C = macro_affinity.place(r, aff, seed=1)
    assert np.allclose(C, macro_affinity.place(r, aff, seed=1))
    D = np.linalg.norm(C[:, None] - C[None], axis=2)
    over = (r[:, None] + r[None] - D)[np.triu_indices(7, 1)]
    assert over.max() < 1.0, over.max()
    same = np.mean([D[0, 1], D[0, 2], D[1, 2], D[3, 4], D[3, 5], D[4, 5]])
    diff = np.mean([D[i, j] for i in range(3) for j in range(3, 6)])
    assert same < 0.7 * diff, (same, diff)


def main():
    d = write_world()
    check_build(d)
    check_query(Atlas(d.atlas))
    check_http()
    check_rules()
    check_affinity()
    print("*** ATLAS TEST PASSED ***")


if __name__ == "__main__":
    main()
