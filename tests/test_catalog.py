"""E2E 統合スイート: 合成 fixture → フルチェーン → 各機能の統合・単体検証。

チェーン: fixtures -> parse -> edges -> dedup -> detect -> subdivide -> metrics ->
cluster -> categories -> purity(v2) -> build_galaxy_catalog -> layout(global/local/
並列/recompose) -> export(atlas) -> audit_layout。
加えて、移設済みモジュールの単体検証(語幹正規化・flatness/adjacency/medium_local/
cone 散布・セクタアンカー/rank 成層/ロバスト正規化・包含クランプ回帰 fixture・
平坦度ドメイン・cp932 コンソール回帰・タイル往復)を同一 BASE 上で実施する。

注意: ステージ単体の契約テストは tests/test_stages_*.py / test_pipeline_core.py が
担当し、本ファイルは「複数ステージをまたぐ統合」と「歴史的な単体節」を担う
(テストの役割分担。さらなる細分化の方針は
knowledge/work/pipeline-cleanup.md に記録)。
"""
import json
import os
import subprocess
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, HERE)

from fixture import BASE, build_fixtures  # noqa: E402


def run_wu(*args):
    """python -m wu <args>(canonical CLI 経路。--base は呼び出し側で指定)。"""
    r = subprocess.run([sys.executable, "-m", "wu", *args], capture_output=True,
                       text=True, cwd=ROOT)
    assert r.returncode == 0, f"wu failed:\n{r.stdout}\n{r.stderr}"
    return r.stdout


def run_mod(mod, *args):
    """python -m <mod>(wu.layout.layout_local 等のモジュール CLI 経路)。"""
    r = subprocess.run([sys.executable, "-m", mod, *args], capture_output=True,
                       text=True, cwd=ROOT)
    assert r.returncode == 0, f"{mod} failed:\n{r.stdout}\n{r.stderr}"
    return r.stdout


def check_job_walls():
    """並列ランチャ: walls_secs は、ジョブごとの起動から終了までの時間。"""
    import contextlib
    import io
    import tempfile
    import time
    from types import SimpleNamespace

    import wu.layout.parallel as lp
    from wu.paths import Dirs

    clock = [1000.0]
    took = [31.0, 5.0, 12.0]                # 起動順と終了順が違う

    class Job:
        returncode = 0

        def __init__(self, *_a, **_k):
            self.end = clock[0] + took.pop(0)

        def poll(self):
            return 0 if clock[0] >= self.end else None

        def communicate(self):
            assert self.poll() == 0, "終わる前に待った"

    def sleep(secs):
        clock[0] += secs

    want = list(took)
    with tempfile.TemporaryDirectory(prefix="wu_walls_") as tmp:
        dirs = Dirs(tmp)
        lay = dirs.layout_run("r")
        os.makedirs(lay)
        os.makedirs(dirs.community_full)
        open(os.path.join(lay, "galaxy_positions.parquet"), "wb").close()
        np.save(os.path.join(dirs.community_full, "membership_g.npy"), np.arange(3))
        real = {k: getattr(lp, k) for k in ("time", "subprocess", "share_anchors")}
        lp.time = SimpleNamespace(time=lambda: clock[0], sleep=sleep, strftime=time.strftime)
        lp.subprocess = SimpleNamespace(
            Popen=Job, STDOUT=subprocess.STDOUT,
            run=lambda *_a, **_k: SimpleNamespace(returncode=0))
        lp.share_anchors = lambda *_a: None
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                lp.main(SimpleNamespace(
                    base=tmp, run="r", galaxy_tag="g", jobs=3, fr_mode="ml",
                    ml_threshold=2000, ml_niter=60, anchor_mode="sector",
                    fr_norm="p98", sector_ratio=0.5))
        finally:
            for k, v in real.items():
                setattr(lp, k, v)
        with open(os.path.join(lay, "parallel_meta.json"), encoding="utf-8") as f:
            meta = json.load(f)
    walls = meta["walls_secs"]
    # 監視の間隔(2 秒)だけ、実際より長くなりうる
    assert all(0 <= w - t <= 2.0 for w, t in zip(walls, want, strict=True)), (walls, want)
    assert [j["wall_secs"] for j in meta["jobs_detail"]] == walls, meta
    assert meta["total_secs"] == max(walls), meta


def main():
    check_job_walls()
    if os.path.exists(BASE):
        import shutil
        shutil.rmtree(BASE)
    build_fixtures()

    from wu.buildedges import build_edges
    from wu.catparse import build_category_artifacts
    from wu.dumpio import FILES
    from wu.paths import Dirs
    from wu.sqlparse import (build_linktarget_artifacts, build_page_artifacts,
                             build_redirect_artifacts)

    dirs = Dirs(BASE)
    dirs.ensure_core()
    build_page_artifacts(dirs.dump_file(FILES["page"]), dirs.parsed, dirs.meta, chunk_bytes=1 << 20)
    build_linktarget_artifacts(dirs.dump_file(FILES["linktarget"]), dirs.parsed, dirs.meta, chunk_bytes=1 << 20)
    build_redirect_artifacts(dirs.dump_file(FILES["redirect"]), dirs.parsed, dirs.meta, chunk_bytes=1 << 20)
    build_edges(dirs.dump_file(FILES["pagelinks"]), dirs.parsed, dirs.edges_bin,
                dirs.edges_ckpt, chunk_bytes=1 << 20)
    build_category_artifacts(dirs.dump_file(FILES["categorylinks"]),
                             dirs.dump_file(FILES["linktarget"]), dirs.parsed, dirs.graph)

    import wu.community.fullgraph as rfl

    rfl.cmd_dedup(dirs)
    rfl.cmd_detect(dirs, [1.0], force=True)                       # membership_res1
    rfl.cmd_subdivide(dirs, "res1", min_size=3, max_galaxy=6,
                      sub_resolution=1.0, depth=4, out_tag="res1_s")
    rfl.cmd_metrics(dirs, "res1_s")                               # per_community + pairs
    rfl.cmd_cluster(dirs, "res1_s")                               # clusters_node

    run_wu("--base", BASE, "run", "purity", "--galaxy-tag", "res1_s")
    out = run_wu("--base", BASE, "run", "catalog", "--galaxy-tag", "res1_s",
                 "--macro-tag", "res1", "--set", "catalog.top_neighbors=4",
                 "--set", "catalog.top_pairs=100")

    # ---- assertions
    final = os.path.join(BASE, "final")
    for f in ("galaxies.parquet", "macros.parquet", "galaxy_pairs_topK.parquet",
              "macro_pairs.parquet", "catalog_meta.json"):
        assert os.path.exists(os.path.join(final, f)), f
    meta = json.load(open(os.path.join(final, "catalog_meta.json"), encoding="utf-8"))
    assert meta["containment_violations"] == 0, meta
    assert meta["n_articles"] == 60, meta

    import pyarrow.parquet as pq
    g = pq.read_table(os.path.join(final, "galaxies.parquet")).to_pydict()
    G = len(g["galaxy_id"])
    assert G == meta["n_galaxies"]
    assert sum(g["n_articles"]) == 60
    assert sum(g["is_dust"]) == meta["n_dust"]
    # every non-dust galaxy with edges has neighbors string; weights positive
    for i in range(G):
        if g["n_neighbors"][i] > 0:
            assert g["top_neighbors"][i] != ""
            for part in g["top_neighbors"][i].split(","):
                gid, wgt = part.split(":")
                assert 0 <= int(gid) < G and int(wgt) > 0

    m = pq.read_table(os.path.join(final, "macros.parquet")).to_pydict()
    assert sum(m["n_articles"]) == 60
    mp = pq.read_table(os.path.join(final, "macro_pairs.parquet")).to_pydict()
    gp = pq.read_table(os.path.join(final, "galaxy_pairs_topK.parquet")).to_pydict()
    if len(mp["w"]):
        assert max(mp["w"]) >= min(mp["w"])
    if len(gp["w"]):
        assert gp["w"][0] >= gp["w"][-1]  # sorted desc

    # ---- catalog v2 curation columns
    assert "display_class" in g and "name_source" in g
    assert set(g["display_class"]) <= {"galaxy", "medium", "dust"}
    assert sum(g["display_class"][i] == "dust" for i in range(G)) == meta["n_dust"]

    # ---- 保守サフィックスの語幹正規化(_stem_name 単体)
    from wu.community import catalog as bgc
    for _src, _want in [("シングル関連のスタブ項目", "シングル"),
                        ("アイドルに関するスタブ", "アイドル"),
                        ("山岳関連のスタブ項目", "山岳"),
                        ("神道関連のスタブ項目", "神道"),
                        ("サッカー選手に関するスタブ項目", "サッカー選手"),
                        ("野球に関する記事", "野球"),
                        ("天文学に関する記事の一覧", "天文学"),
                        ("地理座標系の一覧", "地理座標系")]:
        assert bgc._stem_name(_src) == _want, (_src, bgc._stem_name(_src))
    for _src in ["数学", "スタブ", "すべてのスタブ記事の一覧", "Xのスタブ"]:
        assert bgc._stem_name(_src) == "", _src  # 非該当/語幹短すぎ/ブラックリスト

    # ---- global layout smoke (canonical: full 3D, sphere relax,
    #      bary placement for mediums AND unlinked galaxies, no baked lens)
    out2 = run_wu("--base", BASE, "run", "layout_global",
                  "--galaxy-tag", "res1_s", "--run", "r_main")

    # ---- version-skew regression: pre-v2 catalog (macros without is_dust,
    #      galaxies without display_class) must still lay out with a warning
    import pyarrow as _pa
    _mpath = os.path.join(final, "macros.parquet")
    _mt = pq.read_table(_mpath)
    pq.write_table(_mt.drop(["is_dust"]), _mpath)
    _gpath = os.path.join(final, "galaxies.parquet")
    _gt = pq.read_table(_gpath)
    pq.write_table(_gt.drop(["display_class"]), _gpath)
    out_skew = run_wu("--base", BASE, "run", "layout_global",
                      "--galaxy-tag", "res1_s", "--run", "r_main")
    assert "pre-v2" in out_skew, "skew warning not emitted:\n" + out_skew[-1200:]
    # restore v2 catalog files (skew block degraded them in place).
    # --force 必須: catalog は成果物ステージで「生成物あり → skip」のため、
    # 意図的な作り直し(劣化ファイルの復元)は force で明示する。
    run_wu("--base", BASE, "run", "catalog", "--force",
           "--galaxy-tag", "res1_s",
           "--macro-tag", "res1", "--set", "catalog.top_neighbors=4",
           "--set", "catalog.top_pairs=100")

    lay = os.path.join(BASE, "layout", "r_main")
    for f in ("galaxy_positions.parquet", "macro_positions.parquet",
              "layout_meta.json", "preview.png"):
        assert os.path.exists(os.path.join(lay, f)), f
    gpos = pq.read_table(os.path.join(lay, "galaxy_positions.parquet")).to_pydict()
    assert len(gpos["galaxy_id"]) == G
    import numpy as _np
    xyz = _np.stack([gpos["x"], gpos["y"]])
    assert _np.isfinite(xyz).all(), "non-finite coords"
    assert _np.asarray(gpos["radius"]).min() >= 0
    lm = json.load(open(os.path.join(lay, "layout_meta.json"), encoding="utf-8"))
    assert lm["n_galaxies"] == G
    assert set(lm["quality"]) >= {"macro_native_overlap_frac", "galaxy_spill_frac",
                                  "galaxy_spill_count", "macro_proj_overlap",
                                  "galaxy_overlap_frac", "galaxy_flat_mean",
                                  "galaxy_flat_p90", "galaxy_flat_n_macros",
                                  "galaxy_flat_domain_min",
                                  "macro_adj_recall_top5",
                                  "macro_adj_spearman"}, lm
    assert lm["quality"]["galaxy_flat_domain_min"] == 8, lm["quality"]
    assert set(lm["quality"]["macro_proj_overlap"]) >= {"top_z", "side_x", "random_mean"}
    # canonical schema: baked-lens placement knobs must not exist at all
    for gone in ("dim", "z_squash", "galaxy_relax", "medium_place"):
        assert gone not in lm, f"{gone} should have been removed"
        assert gone not in lm["mode"], f"mode.{gone} should have been removed"
    assert lm["mode"]["canonical"] is True, lm["mode"]
    assert lm["mode"]["macro_dim"] == 3
    assert os.path.exists(os.path.join(lay, "preview.png"))
    assert any(f.startswith("preview_macro3d") and f.endswith(".html")
               for f in os.listdir(lay)), os.listdir(lay)

    # --- 3D containment regression on the canonical run: every placed non-dust
    #     galaxy sphere must fit inside its macro sphere (|c| + r <= Rm). Catches
    #     z-composition bugs and the pancake/lens regressions).
    mpos = pq.read_table(os.path.join(lay, "macro_positions.parquet")).to_pydict()
    mxyz = _np.stack([mpos["x"], mpos["y"], mpos["z"]], axis=1)
    mr = _np.asarray(mpos["radius"])
    gxyz = _np.stack([gpos["x"], gpos["y"], gpos["z"]], axis=1)
    gr = _np.asarray(gpos["radius"])
    placed_mask = gr > 0
    cls_g = [str(c) for c in gpos["display_class"]]
    nondust = placed_mask & _np.asarray([c != "dust" for c in cls_g])
    mi_nd = _np.asarray(gpos["macro_id"])[nondust]
    d3_nd = _np.linalg.norm(gxyz[nondust] - mxyz[mi_nd], axis=1)
    assert (d3_nd + gr[nondust] <= mr[mi_nd] * 1.02 + 1e-9).all(), \
        f"non-dust galaxy bodies outside macro sphere: " \
        f"{int((d3_nd + gr[nondust] > mr[mi_nd] * 1.02).sum())}"
    q = lm["quality"]
    if q["galaxy_flat_mean"] is not None:
        assert 0.0 <= q["galaxy_flat_mean"] <= 1.0, q
        assert 0.0 <= q["galaxy_flat_p90"] <= 1.0, q

    # ---- A6: galaxy_spill_ids recording + read-only layout audit
    #      (python -m wu run audit_layout). The fixture run is spill-free, so the
    #      meta/audit cross-check must be silent and the ids list empty.
    assert "galaxy_spill_ids" in q, q.keys()
    assert q["galaxy_spill_ids"] == [] and q["galaxy_spill_count"] == 0, q
    import wu.audit.layout as al

    # (a) fixture e2e: the audit must reproduce the meta numbers (same galaxy
    #     set, same flatness formula) and emit no cross-check WARN when clean
    res_main = al.audit(Dirs(BASE), "r_main")
    assert res_main["summary"]["n_spill"] == q["galaxy_spill_count"] == 0
    assert res_main["spill"] == []
    if q["galaxy_flat_mean"] is not None:
        assert abs(res_main["summary"]["flat_mean"]
                   - q["galaxy_flat_mean"]) < 1e-4, res_main["summary"]
        assert abs(res_main["summary"]["flat_p90"]
                   - q["galaxy_flat_p90"]) < 1e-4, res_main["summary"]
    assert not [w for w in res_main["warnings"] if "WARN" in w], \
        res_main["warnings"]

    # (b) planted spill on a synthetic run (hand-built parquets under BASE):
    #     detection / dust + R=0-macro exclusion / excess matches hand math /
    #     per-macro flatness + bary_frac / catalog WITHOUT name column and
    #     WITHOUT macros.parquet (the hardening path: degrade, never KeyError)
    tmpb = os.path.join(BASE, "audit_tmp")
    os.makedirs(os.path.join(tmpb, "final"), exist_ok=True)
    sp_run = os.path.join(tmpb, "layout", "r_spill")
    os.makedirs(sp_run, exist_ok=True)
    pq.write_table(_pa.table({
        "macro_id": _pa.array([0, 1, 2], type=_pa.int32()),
        "x": [0.0, 500.0, 0.0], "y": [0.0, 0.0, 900.0], "z": [0.0, 0.0, 0.0],
        "radius": [50.0, 40.0, 0.0],
        "n_articles": _pa.array([100, 200, 5], type=_pa.int32()),
        "n_galaxies": _pa.array([2, 4, 1], type=_pa.int32()),
        "is_dust": [False, False, True],
    }), os.path.join(sp_run, "macro_positions.parquet"))
    pq.write_table(_pa.table({
        "galaxy_id": _pa.array(np.arange(8), type=_pa.int32()),
        "macro_id": _pa.array([0, 0, 0, 2, 1, 1, 1, 1], type=_pa.int32()),
        # gid0: d3=50.7, r=5 -> (d3+r)/Rm = 1.114, excess = 5.7 (planted)
        "x": [50.7, 10.0, 9000.0, 0.0, 490.0, 510.0, 500.0, 500.0],
        "y": [0.0] * 8,
        "z": [0.0] * 8,
        "radius": [5.0, 5.0, 3.0, 4.0, 4.0, 4.0, 4.0, 4.0],
        "display_class": ["galaxy", "galaxy", "dust", "galaxy",
                          "galaxy", "medium", "galaxy", "galaxy"],
        "n_articles": _pa.array([20, 15, 1, 3, 30, 25, 30, 30],
                                type=_pa.int32()),
    }), os.path.join(sp_run, "galaxy_positions.parquet"))
    with open(os.path.join(sp_run, "layout_meta.json"), "w",
              encoding="utf-8") as f:
        json.dump({"generated_at": "test", "pack": 0.6, "r_spacing": 1.5,
                   "seed": 42, "macro_w_power": 1.0,
                   "mode": {"canonical": True},
                   "quality": {"galaxy_spill_count": 1,
                               "galaxy_spill_frac": 0.16667,
                               "galaxy_spill_ids": [0],
                               "galaxy_flat_mean": 1.0,
                               "galaxy_flat_p90": 1.0}}, f)
    # minimal catalog: NO name / rep_titles / display_class columns at all
    pq.write_table(_pa.table({
        "galaxy_id": _pa.array(np.arange(8), type=_pa.int32()),
        "n_articles": _pa.array([20, 15, 1, 3, 30, 25, 30, 30],
                                type=_pa.int32()),
    }), os.path.join(tmpb, "final", "galaxies.parquet"))
    # intra pairs: 0-1 (macro0, both linked); 4-6 (macro1); 1-5 is cross-macro
    pq.write_table(_pa.table({
        "a": _pa.array([0, 4, 1], type=_pa.int64()),
        "b": _pa.array([1, 6, 5], type=_pa.int64()),
        "w": [3.0, 2.0, 1.0],
    }), os.path.join(tmpb, "final", "galaxy_pairs_topK.parquet"))

    res_sp = al.audit(Dirs(tmpb), "r_spill")
    sp = res_sp["spill"]
    assert [r["gid"] for r in sp] == [0], sp          # dust/R=0 excluded
    assert abs(sp[0]["ratio"] - 1.114) < 1e-9, sp     # (d3+r)/Rm
    assert abs(sp[0]["excess"] - 5.7) < 1e-9, sp      # hand-computed excess
    assert abs(sp[0]["r_over_Rm"] - 0.1) < 1e-9, sp
    assert sp[0]["name"] == "", sp                    # missing name -> ""
    rows_m = {r["macro_id"]: r for r in res_sp["macros"]}
    assert 2 not in rows_m, rows_m                    # dust macro has no row
    assert rows_m[1]["flat"] > 0.95, rows_m[1]        # coplanar cloud ~ 1.0
    assert abs(rows_m[1]["bary_frac"] - 0.5) < 1e-12, rows_m[1]
    assert rows_m[1]["n_medium"] == 1 and rows_m[1]["n_unlinked"] == 1
    assert rows_m[0]["flat"] is None and rows_m[0]["bary_frac"] == 0.0
    assert res_sp["corr"] is None and res_sp["summary"]["corr_n"] == 1
    assert not [w for w in res_sp["warnings"] if "WARN" in w], \
        res_sp["warnings"]

    # CLI: report renders (exit 0); a missing run fails fast with the
    # regeneration command in the message (exit 2)
    r_cli = subprocess.run(
        [sys.executable, "-m", "wu", "--base", tmpb, "run", "audit_layout",
         "--run", "r_spill"], capture_output=True, text=True, cwd=ROOT)
    assert r_cli.returncode == 0 and "spill 一覧" in r_cli.stdout, \
        r_cli.stdout + r_cli.stderr
    # 存在しない run: 計画段階の入力チェックで rc=2、案内に生成ステージ名が出る
    r_miss = subprocess.run(
        [sys.executable, "-m", "wu", "--base", tmpb, "run", "audit_layout",
         "--run", "r_nosuch"], capture_output=True, text=True, cwd=ROOT)
    assert r_miss.returncode == 2, r_miss.stdout + r_miss.stderr
    assert "layout_global" in (r_miss.stdout + r_miss.stderr), \
        r_miss.stdout + r_miss.stderr

    # cross-check WARN path: wrong meta numbers must surface, never silent
    mpath = os.path.join(sp_run, "layout_meta.json")
    mm = json.load(open(mpath, encoding="utf-8"))
    mm["quality"]["galaxy_spill_count"] = 3
    mm["quality"]["galaxy_spill_ids"] = [0, 99]
    with open(mpath, "w", encoding="utf-8") as f:
        json.dump(mm, f)
    res_w = al.audit(Dirs(tmpb), "r_spill")
    assert any("spill 件数の不一致" in w for w in res_w["warnings"]), \
        res_w["warnings"]
    assert any("galaxy_spill_ids" in w for w in res_w["warnings"]), \
        res_w["warnings"]

    # ---- cp932 console regression (Windows): subprocess stdio is a PIPE and
    #      Python then uses the ANSI codepage (cp932), which cannot encode
    #      chars like ≈ / ≥ / — (UnicodeEncodeError, user-local failure).
    #      Force cp932 on ANY platform and verify every printed path encodes.
    import contextlib
    import io as _io
    env932 = {k: v for k, v in os.environ.items() if k != "PYTHONUTF8"}
    env932["PYTHONIOENCODING"] = "cp932"
    r_932 = subprocess.run(
        [sys.executable, "-m", "wu", "--base", tmpb, "run", "audit_layout",
         "--run", "r_spill"], capture_output=True, env=env932, cwd=ROOT)
    err932 = r_932.stderr.decode("cp932", "replace")
    assert r_932.returncode == 0, err932[-1500:]
    assert "UnicodeEncodeError" not in err932, err932[-1500:]
    out932 = r_932.stdout.decode("cp932")
    assert "spill 一覧" in out932 and "WARN" in out932, out932[:400]
    assert "?" not in out932, "encoding guard fired: non-encodable char left"
    # print_report paths: WARN lines, both corr verdicts, corr=None, flat=None
    for txt_res in (res_sp, res_w,
                    {**res_sp, "corr": 0.7,
                     "summary": {**res_sp["summary"], "corr_n": 5}},
                    {**res_sp, "corr": -0.2,
                     "summary": {**res_sp["summary"], "corr_n": 5}}):
        buf = _io.StringIO()
        with contextlib.redirect_stdout(buf):
            al.print_report(txt_res)
        buf.getvalue().encode("cp932")             # must not raise
    # fail-fast message and optional-catalog warnings are printed text too
    try:
        al.load_run(Dirs(tmpb), "r_nosuch")
        raise AssertionError("missing run must raise RunMissing")
    except al.RunMissing as e_miss:
        str(e_miss).encode("cp932")
    for w_cat in al.load_catalog(Dirs(os.path.join(tmpb, "nope")))["warnings"]:
        w_cat.encode("cp932")

    # ---- containment regression (unconditional clamp): a macro with a
    #      SINGLE regular, pairless galaxy used to skip the clamp entirely and
    #      its fibonacci slot pushed the galaxy outside the macro sphere —
    #      (d3+r)/Rm = 1.114 measured with the gated-clamp code on this exact
    #      fixture shape (single n=20 galaxy + 5x200k-article macro). With the
    #      clamp unconditional the galaxy is projected exactly onto the
    #      boundary (ratio 1.000), spill vanishes by construction, and
    #      audit_layout must agree end-to-end.
    fxb = os.path.join(BASE, "spill_fixture")
    fx_final = os.path.join(fxb, "final")
    os.makedirs(fx_final, exist_ok=True)
    pq.write_table(_pa.table({
        "galaxy_id": _pa.array(np.arange(6), type=_pa.int32()),
        "macro_id": _pa.array([0, 1, 1, 1, 1, 1], type=_pa.int32()),
        "n_articles": _pa.array([20] + [200000] * 5, type=_pa.int32()),
        "is_dust": [False] * 6,
        "display_class": ["galaxy"] * 6,
    }), os.path.join(fx_final, "galaxies.parquet"))
    pq.write_table(_pa.table({
        "macro_id": _pa.array([0, 1], type=_pa.int32()),
        "n_articles": _pa.array([20, 1000000], type=_pa.int32()),
        "n_galaxies": _pa.array([1, 5], type=_pa.int32()),
        "is_dust": [False, False],
    }), os.path.join(fx_final, "macros.parquet"))
    pq.write_table(_pa.table({          # gid0: NO pairs at all (pairless)
        "a": _pa.array([1, 2, 3, 4], type=_pa.int64()),
        "b": _pa.array([2, 3, 4, 5], type=_pa.int64()),
        "w": [4.0, 3.0, 2.0, 1.0],
    }), os.path.join(fx_final, "galaxy_pairs_topK.parquet"))
    pq.write_table(_pa.table({
        "macro_a": _pa.array([0], type=_pa.int64()),
        "macro_b": _pa.array([1], type=_pa.int64()),
        "w": [10.0],
    }), os.path.join(fx_final, "macro_pairs.parquet"))
    r_fx = subprocess.run(
        [sys.executable, "-m", "wu", "--base", fxb, "run", "layout_global",
         "--run", "r_fx"], capture_output=True, text=True, cwd=ROOT)
    assert r_fx.returncode == 0, r_fx.stdout[-2000:] + r_fx.stderr[-2000:]
    lm_fx = json.load(open(os.path.join(fxb, "layout", "r_fx",
                                        "layout_meta.json"), encoding="utf-8"))
    assert lm_fx["quality"]["galaxy_spill_count"] == 0, lm_fx["quality"]
    assert lm_fx["quality"]["galaxy_spill_ids"] == [], lm_fx["quality"]
    gpx = pq.read_table(os.path.join(
        fxb, "layout", "r_fx", "galaxy_positions.parquet")).to_pydict()
    mpx = pq.read_table(os.path.join(
        fxb, "layout", "r_fx", "macro_positions.parquet")).to_pydict()
    c0 = _np.array([gpx["x"][0], gpx["y"][0], gpx["z"][0]])
    mc0 = _np.array([mpx["x"][0], mpx["y"][0], mpx["z"][0]])
    R0, r0 = float(mpx["radius"][0]), float(gpx["radius"][0])
    d0 = float(_np.linalg.norm(c0 - mc0))
    assert r0 <= 0.9 * R0 + 1e-9, (r0, R0)            # volume cap active
    assert d0 + r0 <= R0 + 1e-9, (d0, r0, R0)         # containment (was 1.114)
    assert d0 + r0 >= R0 - 1e-9, (d0, r0, R0)         # clamped ONTO the limit
    res_fx = al.audit(Dirs(fxb), "r_fx")
    assert res_fx["summary"]["n_spill"] == 0 and res_fx["spill"] == []
    assert not [w for w in res_fx["warnings"] if "WARN" in w], \
        res_fx["warnings"]

    # ---- flatness domain revision: quality flat stats cover macros with
    #      FLAT_MIN_MEMBERS (8)+ members only (small-n eigenvalue bias: an
    #      ISOTROPIC cloud measures ~0.96 at n=4), and audit_layout judges the
    #      small ones against per-n isotropic nulls (* = real pancake)
    fxd = os.path.join(BASE, "flat_fixture")
    fxdf = os.path.join(fxd, "final")
    os.makedirs(fxdf, exist_ok=True)
    N0 = 9
    pq.write_table(_pa.table({
        "galaxy_id": _pa.array(np.arange(N0 + 2), type=_pa.int32()),
        "macro_id": _pa.array([0] * N0 + [1, 1], type=_pa.int32()),
        "n_articles": _pa.array([100] * N0 + [50, 50], type=_pa.int32()),
        "is_dust": [False] * (N0 + 2),
        "display_class": ["galaxy"] * (N0 + 2),
    }), os.path.join(fxdf, "galaxies.parquet"))
    pq.write_table(_pa.table({
        "macro_id": _pa.array([0, 1], type=_pa.int32()),
        "n_articles": _pa.array([900, 100], type=_pa.int32()),
        "n_galaxies": _pa.array([9, 2], type=_pa.int32()),
        "is_dust": [False, False],
    }), os.path.join(fxdf, "macros.parquet"))
    pq.write_table(_pa.table({          # chain inside macro0, single pair in 1
        "a": _pa.array(list(range(N0 - 1)) + [N0], type=_pa.int64()),
        "b": _pa.array(list(range(1, N0)) + [N0 + 1], type=_pa.int64()),
        "w": [1.0] * N0,
    }), os.path.join(fxdf, "galaxy_pairs_topK.parquet"))
    pq.write_table(_pa.table({
        "macro_a": _pa.array([0], type=_pa.int64()),
        "macro_b": _pa.array([1], type=_pa.int64()),
        "w": [5.0],
    }), os.path.join(fxdf, "macro_pairs.parquet"))
    r_fd = subprocess.run(
        [sys.executable, "-m", "wu", "--base", fxd, "run", "layout_global",
         "--run", "r_dom"], capture_output=True, text=True, cwd=ROOT)
    assert r_fd.returncode == 0, r_fd.stdout[-2000:] + r_fd.stderr[-2000:]
    lm_fd = json.load(open(os.path.join(fxd, "layout", "r_dom",
                                        "layout_meta.json"), encoding="utf-8"))
    # only the 9-member macro is in the flat domain (the 2-member one is not)
    assert lm_fd["quality"]["galaxy_flat_domain_min"] == 8
    assert lm_fd["quality"]["galaxy_flat_n_macros"] == 1, lm_fd["quality"]
    assert lm_fd["quality"]["galaxy_flat_mean"] is not None
    res_fd = al.audit(Dirs(fxd), "r_dom")
    assert res_fd["summary"]["n_flat_macros"] == 1
    assert abs(res_fd["summary"]["flat_mean"]
               - lm_fd["quality"]["galaxy_flat_mean"]) < 1e-4, res_fd["summary"]
    assert res_fd["summary"]["flat_domain_min"] == 8
    assert res_fd["summary"]["n_flat_macros_wide"] == 1   # macro1(2成員)は両ドメイン外
    rows_fd = {r["macro_id"]: r for r in res_fd["macros"]}
    r0 = rows_fd[0]
    assert r0["null_p90"] is not None and 0.0 < r0["null_p90"] < 1.0
    assert r0["true_disk"] == (r0["flat"] > r0["null_p90"])
    assert rows_fd[1]["flat"] is None and rows_fd[1]["null_p90"] is None
    # the null baseline itself: isotropic clouds must measure high at small n
    # (the bias this revision works around) and lower at large n
    assert al._null_flat(4)[0] > 0.9 > al._null_flat(40)[0]

    # ---- layout helper unit tests (flatness / adjacency / medium_local / fib slots)
    import wu.layout.layout_global as lg

    rng_t = _np.random.default_rng(7)
    planar = _np.stack([rng_t.normal(size=200), rng_t.normal(size=200),
                        _np.zeros(200)], axis=1)
    f_pl = lg.flatness(planar)
    f_sp = lg.flatness(rng_t.normal(size=(200, 3)))
    assert f_pl > 0.95, f_pl                                   # pancake ~ 1
    assert f_sp < f_pl - 0.1, (f_sp, f_pl)                     # isotropic < pancake
    assert lg.flatness(_np.zeros((2, 3))) == 0.0               # degenerate

    # chain graph on a line, weights decreasing with distance -> perfect recall
    centers_t = _np.array([[0.0, 0, 0], [10, 0, 0], [25, 0, 0], [45, 0, 0]])
    adjm = lg.macro_adjacency(centers_t, [(0, 1), (1, 2), (2, 3)],
                              [3.0, 2.0, 1.0], k=3)
    assert adjm["recall"] == 1.0, adjm
    assert adjm["spearman"] is not None and adjm["spearman"] < -0.9, adjm
    tiny = lg.macro_adjacency(_np.zeros((2, 3)), [(0, 1)], [1.0])
    assert tiny["recall"] is None and tiny["spearman"] is None

    # medium_local: intra-macro centroid / cross-macro boundary point / fallback
    mcen = _np.array([[0.0, 0, 0], [200, 0, 0]])
    mof = _np.array([0, 0, 0, 1])          # gid0 = medium, 1/2 regular, 3 other macro
    midx_t = {0: 0, 1: 1}
    reg_local = {1: _np.array([-10.0, 0, 0]), 2: _np.array([10.0, 0, 0])}
    p_in = lg.medium_local(reg_local, [(1, 1.0), (2, 1.0)], mcen, mof,
                           midx_t, 0, 50.0, 1.0, 42)
    assert _np.allclose(p_in, [0, 0, 0], atol=1e-9), p_in
    # cone spread: a cross-macro contribution lands INSIDE a deterministic
    # cone around the neighbour direction (was: one exact rim point at 0.85 that
    # every galaxy sharing this neighbour collapsed onto -> flat cap)
    rim_t = 50.0 - 1.0
    p_cross = lg.medium_local(reg_local, [(3, 1.0)], mcen, mof, midx_t,
                              0, 50.0, 1.0, 42)
    assert p_cross[0] > 0, p_cross                        # faces the neighbour
    ang_c = _np.arccos(_np.clip(p_cross[0] / _np.linalg.norm(p_cross), -1, 1))
    assert ang_c <= lg._CONE_MAX + 1e-12, (ang_c, lg._CONE_MAX)
    dep_c = _np.linalg.norm(p_cross) / rim_t
    assert 0.35 - 1e-12 <= dep_c <= 0.95 + 1e-12, dep_c   # depth keeps containment
    assert _np.array_equal(p_cross, lg.medium_local(      # deterministic
        reg_local, [(3, 1.0)], mcen, mof, midx_t, 0, 50.0, 1.0, 42))
    # 12 unlinked galaxies sharing ONE dominant neighbour macro: distinct
    # positions (old impl: all identical -> min dist 0), off-plane cloud
    # (old impl after relax: thin cap), inside the cone, inside the sphere
    pts12 = _np.stack([lg.medium_local(reg_local, [(3, 1.0)], mcen, mof,
                                       midx_t, 0, 50.0, 1.0, 42 + k)
                       for k in range(12)])
    dd12 = _np.linalg.norm(pts12[:, None] - pts12[None, :], axis=2)
    iu12 = _np.triu_indices(12, 1)
    assert dd12[iu12].min() > 1.0, dd12[iu12].min()       # measured 10.34
    assert lg.flatness(pts12) < 0.9, lg.flatness(pts12)   # measured 0.8045
    ang12 = _np.arccos(_np.clip(
        pts12[:, 0] / _np.linalg.norm(pts12, axis=1), -1, 1))
    assert ang12.max() <= lg._CONE_MAX + 1e-12, ang12.max()
    dep12 = _np.linalg.norm(pts12, axis=1) / rim_t
    assert (dep12 >= 0.35 - 1e-12).all() and (dep12 <= 0.95 + 1e-12).all()
    assert (pts12[:, 0] > 0).all()
    p_fb = lg.medium_local(reg_local, [], mcen, mof, midx_t, 0, 50.0, 1.0, 42)
    assert 0 < _np.linalg.norm(p_fb) <= (50.0 - 1.0) * 0.6 * 1.2, p_fb
    p_fb2 = lg.medium_local(reg_local, [], mcen, mof, midx_t, 0, 50.0, 1.0, 42,
                            fallback=_np.array([1.0, 2.0, 3.0]))
    assert _np.allclose(p_fb2, [1.0, 2.0, 3.0]), p_fb2

    # _fib_ball_slots: volume-uniform BALL (not a plane), deterministic, bounded
    S = lg._fib_ball_slots(60, 10.0, 42)
    assert S.shape == (60, 3)
    assert (_np.linalg.norm(S, axis=1) <= 10.0 + 1e-9).all()
    assert lg.flatness(S) < 0.9, lg.flatness(S)
    assert _np.allclose(S, lg._fib_ball_slots(60, 10.0, 42))
    assert lg._fib_ball_slots(0, 10.0).shape == (0, 3)

    # ---- sector anchors: dominant neighbour, top-2 blend, confidence
    import wu.layout.layout_local as ll
    prep_t = {"near_g": _np.array([[1, 2], [1, 2]], _np.int32),
              "near_w": _np.array([[3, 1], [2, 2]], _np.int32),
              "ext": _np.array([4, 4], _np.int32)}
    cen_t = _np.array([[0.0, 0, 0], [10.0, 0, 0], [0.0, 10.0, 0]])
    dv, cf = ll.build_anchor_dirs(prep_t, _np.array([0, 0, 0]), cen_t, 2,
                                  ratio=0.5)
    d1 = _np.array([1.0, 0, 0]); d2 = _np.array([0.0, 1.0, 0])
    assert _np.allclose(dv[0], d1, atol=1e-12), dv[0]     # 1 < 0.5*3: no blend
    assert abs(cf[0] - 0.75) < 1e-12, cf[0]
    exp1 = (2 * d1 + 2 * d2); exp1 = exp1 / _np.linalg.norm(exp1)
    assert _np.allclose(dv[1], exp1, atol=1e-12), dv[1]   # 2 >= 0.5*2: blend
    assert abs(cf[1] - 1.0) < 1e-12, cf[1]
    dv0, cf0 = ll.build_anchor_dirs(
        {"near_g": _np.full((2, 2), -1, _np.int32),
         "near_w": _np.zeros((2, 2), _np.int32), "ext": _np.zeros(2, _np.int32)},
        _np.array([0, 0]), cen_t, 2)
    assert not dv0.any() and not cf0.any()

    # ---- rank quantile
    q_t = ll._rank_quantile(_np.array([10.0, 0.0, 5.0]))
    assert _np.allclose(q_t, [1.0, 0.0, 0.5]), q_t
    assert ll._rank_quantile(_np.array([7.0])).tolist() == [0.0]

    # ---- robust norm: recentred, outlier-clamped, body fills the ball
    #      (star 196 + 4 isolated outliers = the real-galaxy situation: a few
    #      weakly-linked articles must not set the scale for the whole cloud)
    star = [(0, i) for i in range(1, 196)]
    c_p = ll._fr_unit(200, star, 5, fr_mode="flat", fr_norm="p98")
    c_m = ll._fr_unit(200, star, 5, fr_mode="flat", fr_norm="max")
    rp = _np.linalg.norm(c_p, axis=1)
    rm = _np.linalg.norm(c_m, axis=1)
    assert rp.max() <= 1.0 + 1e-9, rp.max()
    assert _np.linalg.norm(c_p.mean(axis=0)) < 0.2, c_p.mean(axis=0)
    assert _np.median(rp) > _np.median(rm) * 1.5, (_np.median(rp), _np.median(rm))

    # relax_disks: exactly-coincident bodies must separate (the zero-vector
    # degeneracy that stacked unlinked galaxies onto one point)
    stk = lg.relax_disks(_np.zeros((12, 3)), _np.ones(12) * 5.0, iters=120)
    dd = _np.linalg.norm(stk[:, None, :] - stk[None, :, :], axis=2)
    ii_t, jj_t = _np.triu_indices(12, 1)
    assert (dd[ii_t, jj_t] >= 10.2 * 0.99).all(), dd[ii_t, jj_t].min()

    # fr_layout isolated nodes: 3D arm must fill a BALL (pancake regression
    # guard); the dim=2 experimental arm keeps the planar spiral
    edges_c = [(i, i + 1) for i in range(9)]              # chain over nodes 0..9
    C3 = lg.fr_layout(40, edges_c, None, 3, 42)
    iso3 = C3[10:]
    assert len(iso3) == 30
    assert lg.flatness(iso3) < 0.9, lg.flatness(iso3)      # NOT a disk
    assert (_np.linalg.norm(C3, axis=1) <= 1.0 + 1e-6).all()
    C2 = lg.fr_layout(40, edges_c, None, 2, 42)
    assert C2.shape == (40, 2)
    n2 = _np.linalg.norm(C2[10:], axis=1)
    assert (n2 > 1e-6).all() and (n2 <= 1.0 + 1e-6).all()   # spiral, not origin

    # ---- local (intra-galaxy) article layout, batch range + merge
    run_mod("wu.layout.layout_local", "--base", BASE, "--galaxies", "0-11",
            "--galaxy-tag", "res1_s", "--run", "r_main")
    run_mod("wu.layout.layout_local", "--base", BASE, "--galaxies", "12-9999",
            "--galaxy-tag", "res1_s", "--run", "r_main", "--preview-galaxy", "0")
    assert os.path.exists(os.path.join(lay, "preview_galaxy_0.png"))
    apq = os.path.join(lay, "article_positions.parquet")
    assert os.path.exists(apq), "merged article positions missing"
    apt = pq.read_table(apq).to_pydict()
    assert len(apt["page_id"]) == 60
    P = _np.stack([apt["x"], apt["y"], apt["z"]], axis=1)
    assert _np.isfinite(P).all()
    C3 = _np.stack([gpos["x"], gpos["y"], gpos["z"]], axis=1)
    R3 = _np.asarray(gpos["radius"])
    gid = _np.asarray(apt["galaxy_id"])
    d = _np.linalg.norm(P - C3[gid], axis=1)
    assert (d <= _np.maximum(R3[gid] * 1.25, 1e-6)).all(), "article outside galaxy ball"

    # ---- shared prep artifacts: existence + brute-force equality of the top-2
    #      neighbour galaxies and ext_deg (the foundation must not lose/duplicate edges)
    prep_dir = os.path.join(BASE, "graph", "local_prep", "res1_s")
    for f in ("internal_offs.npy", "internal_buf.npy", "near_g.npy",
              "near_w.npy", "ext_deg.npy", "prep_meta.json"):
        assert os.path.exists(os.path.join(prep_dir, f)), f
    near_g = _np.load(os.path.join(prep_dir, "near_g.npy"))
    near_w = _np.load(os.path.join(prep_dir, "near_w.npy"))
    ext = _np.load(os.path.join(prep_dir, "ext_deg.npy"))
    memb_s = _np.load(os.path.join(BASE, "community", "full", "membership_res1_s.npy"))
    Eu = _np.fromfile(os.path.join(BASE, "graph", "edges_undirected_unique.bin"),
                      dtype=_np.int32).reshape(-1, 2)
    brute = {}
    for u, v in Eu.tolist():
        gu, gv = int(memb_s[u]), int(memb_s[v])
        if gu != gv:
            brute[(u, gv)] = brute.get((u, gv), 0) + 1
            brute[(v, gu)] = brute.get((v, gu), 0) + 1
    for u in range(len(memb_s)):
        top = sorted((-w, g) for (x, g), w in brute.items() if x == u)[:2]
        top += [(0, -1)] * (2 - len(top))
        assert [(-int(w), int(g)) for w, g in zip(near_w[u], near_g[u])] == top, (u, top)
    ext_brute = _np.zeros(len(memb_s), _np.int64)
    for (u, gv), w in brute.items():
        ext_brute[u] += w
    assert _np.array_equal(ext, ext_brute), "ext_deg mismatch"
    intd = _np.load(os.path.join(prep_dir, "int_deg.npy"))
    int_brute = _np.zeros(len(memb_s), _np.int64)
    for u, v in Eu.tolist():
        if memb_s[u] == memb_s[v]:
            int_brute[u] += 1
            int_brute[v] += 1
    assert _np.array_equal(intd, int_brute), "int_deg mismatch"
    pmeta_s = json.load(open(os.path.join(prep_dir, "prep_meta.json"),
                             encoding="utf-8"))
    assert pmeta_s["schema"] == ll.PREP_SCHEMA, pmeta_s
    # internal buckets: per-galaxy edge SET equals brute internal edges
    offs = _np.load(os.path.join(prep_dir, "internal_offs.npy"))
    buf = _np.load(os.path.join(prep_dir, "internal_buf.npy"))
    for g in (0, 1):
        le = buf[offs[g]:offs[g + 1]]
        members_g = _np.flatnonzero(memb_s == g)
        pos_of = {int(m): i for i, m in enumerate(members_g)}
        got_e = sorted(tuple(sorted(e)) for e in le.tolist())
        exp_e = sorted(tuple(sorted((pos_of[u], pos_of[v])))
                       for u, v in Eu.tolist()
                       if memb_s[u] == g and memb_s[v] == g)
        assert got_e == exp_e, f"internal bucket mismatch g={g}"

    # ---- anchor equivalence: chunked bincount == per-edge sum
    anc_new = ll.build_anchors(Eu, memb_s, C3.astype(_np.float64))
    anc_old = _np.zeros((len(memb_s), 3))
    for u, v in Eu.tolist():
        gu, gv = int(memb_s[u]), int(memb_s[v])
        if gu == gv:
            continue
        dd = C3[gv] - C3[gu]
        dd = dd / max(_np.linalg.norm(dd), 1e-9)
        anc_old[u] += dd
        anc_old[v] -= dd
    assert _np.allclose(anc_new, anc_old, atol=1e-9), \
        f"anchor drift: {_np.abs(anc_new - anc_old).max()}"

    # ---- recompose: new global params -> article positions without re-run
    # NOTE: z_squash has no effect on tiny synthetic graphs (igraph FR init is
    # planar for n<=~6), so we vary --pack to force a radius/scale change.
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_c2", "--set", "layout_global.pack=0.3")
    run_wu("--base", BASE, "run", "recompose",
           "--set", "recompose.from_run=r_main", "--set", "recompose.to_run=r_c2")
    p_old = pq.read_table(os.path.join(lay, "article_positions.parquet")).to_pydict()
    p_new = pq.read_table(os.path.join(BASE, "layout", "r_c2",
                                       "article_positions.parquet")).to_pydict()
    assert len(p_new["x"]) == 60
    moved = sum(1 for i in range(60) if abs(p_new["z"][i] - p_old["z"][i]) > 1e-6
                or abs(p_new["x"][i] - p_old["x"][i]) > 1e-6)
    assert moved > 0, "recompose produced identical positions"

    # ---- parallel launcher: all-done branch -> merge only
    run_wu("--base", BASE, "run", "layout_local", "--galaxy-tag", "res1_s",
           "--run", "r_main", "--set", "layout_local.jobs=2")

    # ---- batch invariance: an LPT-split 3-job parallel run must reproduce the
    #      sequential range-split article positions EXACTLY (coordinates are
    #      job-assignment independent by design)
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_par")
    run_wu("--base", BASE, "run", "layout_local", "--galaxy-tag", "res1_s",
           "--run", "r_par", "--set", "layout_local.jobs=3")
    p_par = pq.read_table(os.path.join(BASE, "layout", "r_par",
                                       "article_positions.parquet")).to_pydict()
    assert _np.array_equal(p_par["x"], apt["x"]) and \
        _np.array_equal(p_par["y"], apt["y"]) and \
        _np.array_equal(p_par["z"], apt["z"]), \
        "parallel LPT split changed coordinates"
    pmeta = json.load(open(os.path.join(BASE, "layout", "r_par",
                                        "parallel_meta.json"), encoding="utf-8"))
    assert pmeta["lpt"] is True and pmeta["failures"] == 0, pmeta
    # parallel telemetry: per-galaxy timings must survive parallel mode (job metas ->
    # aggregated by the launcher) and progress/log side files must exist
    assert pmeta["per_galaxy_secs"].get("n", 0) > 0, pmeta
    pjobs = os.path.join(BASE, "layout", "r_par", "parallel_jobs")
    assert os.path.exists(os.path.join(pjobs, "job_00.meta.json")), os.listdir(pjobs)
    assert os.path.exists(os.path.join(pjobs, "job_00.progress")), os.listdir(pjobs)
    assert os.path.exists(os.path.join(pjobs, "job_00.log")), os.listdir(pjobs)
    lmeta = json.load(open(os.path.join(BASE, "layout", "r_par",
                                        "layout_local_meta.json"), encoding="utf-8"))
    assert lmeta["mode"] == "merge-only" and "parallel" in lmeta, lmeta
    assert lmeta["parallel"]["per_galaxy_secs"].get("n", 0) > 0, lmeta

    # ---- fail-fast: galaxy_positions の無い run では、ジョブを spawn する前に
    #      即座に・実行可能な案内(生成コマンド)付きで失敗しなければならない
    for cmd in ([sys.executable, "-m", "wu.layout.layout_local",
                 "--base", BASE, "--galaxy-tag", "res1_s", "--run", "r_noglobal"],
                [sys.executable, "-m", "wu", "--base", BASE, "run", "layout_local",
                 "--galaxy-tag", "res1_s", "--run", "r_noglobal",
                 "--set", "layout_local.jobs=2"]):
        r_nf = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT)
        assert r_nf.returncode != 0, f"{cmd[2]} should fail without globals"
        assert "layout_global" in (r_nf.stdout + r_nf.stderr), r_nf.stderr[-500:]

    # ---- multilevel FR: determinism / validity / quality metrics / gating
    import igraph as _ig
    g1200 = _ig.Graph.Barabasi(1200, m=15, directed=False)
    e1200 = [e.tuple for e in g1200.es]
    c_ml1 = ll._fr_unit(1200, e1200, 7, fr_mode="ml", ml_threshold=300)
    c_ml2 = ll._fr_unit(1200, e1200, 7, fr_mode="ml", ml_threshold=300)
    c_fl = ll._fr_unit(1200, e1200, 7, fr_mode="flat")
    assert _np.array_equal(c_ml1, c_ml2), "multilevel FR not deterministic"
    for c in (c_ml1, c_fl):
        assert _np.isfinite(c).all()
        assert abs(_np.linalg.norm(c, axis=1).max() - 1.0) < 1e-9
    q_ml = ll.galaxy_layout_quality(c_ml1, e1200)
    q_fl = ll.galaxy_layout_quality(c_fl, e1200)
    assert q_ml and q_fl
    assert 0.0 < q_ml["adj_recall"] <= 1.0, q_ml
    assert 0.0 < q_fl["adj_recall"] <= 1.0, q_fl
    # chain graph: spatial nearest neighbours must recover graph neighbours
    chain = [(i, i + 1) for i in range(59)]
    c_ch = ll._fr_unit(60, chain, 1, fr_mode="flat")
    q_ch = ll.galaxy_layout_quality(c_ch, chain)
    assert q_ch and q_ch["adj_recall"] > 0.9, q_ch
    # gating: below --ml-threshold the default (ml) and flat arms must agree
    # EXACTLY (both start from random coordinates)
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_b3a")
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_b3b")
    run_mod("wu.layout.layout_local", "--base", BASE, "--galaxies", "0-5",
            "--galaxy-tag", "res1_s", "--run", "r_b3a")
    run_mod("wu.layout.layout_local", "--base", BASE, "--galaxies", "0-5",
            "--galaxy-tag", "res1_s", "--run", "r_b3b", "--fr-mode", "flat")
    for g in range(6):
        sa = os.path.join(BASE, "layout", "r_b3a", "article_shards", f"gal_{g:06d}.npy")
        sb = os.path.join(BASE, "layout", "r_b3b", "article_shards", f"gal_{g:06d}.npy")
        assert _np.array_equal(_np.load(sa), _np.load(sb)), \
            f"ml/flat differ below threshold (g={g})"
    lm_b3 = json.load(open(os.path.join(BASE, "layout", "r_b3a",
                                        "layout_local_meta.json"), encoding="utf-8"))
    assert lm_b3["params"]["fr_mode"] == "ml"
    assert lm_b3["params"]["ml_threshold"] == 2000
    assert set(lm_b3["fr_quality"]) >= {"n_eval", "adj_recall_mean",
                                        "edge_len_cv_mean", "n_ml_applied"}

    # ---- comparison arms: default (sector+p98) must differ from the sum/max arm
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_leg")
    run_mod("wu.layout.layout_local", "--base", BASE, "--galaxies", "0-11",
            "--galaxy-tag", "res1_s", "--run", "r_leg",
            "--anchor-mode", "sum", "--fr-norm", "max")
    sh_new = _np.load(os.path.join(lay, "article_shards", "gal_000000.npy"))
    sh_leg = _np.load(os.path.join(BASE, "layout", "r_leg", "article_shards",
                                   "gal_000000.npy"))
    assert not _np.array_equal(sh_new, sh_leg), "arms must differ"
    lm_def = json.load(open(os.path.join(BASE, "layout", "r_b3a",
                                         "layout_local_meta.json"),
                            encoding="utf-8"))
    assert lm_def["params"]["anchor_mode"] == "sector"
    assert lm_def["params"]["fr_norm"] == "p98"

    # ---- launcher pass-through: --fr-mode must reach every job and the meta
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_b3c")
    run_wu("--base", BASE, "run", "layout_local", "--galaxy-tag", "res1_s",
           "--run", "r_b3c", "--set", "layout_local.jobs=2",
           "--set", "layout_local.fr_mode=flat")
    pmc = json.load(open(os.path.join(BASE, "layout", "r_b3c",
                                      "parallel_meta.json"), encoding="utf-8"))
    assert pmc["fr_mode"] == "flat" and pmc["failures"] == 0, pmc
    # fr_quality must survive parallel mode (aggregated from job metas; the
    # fixture galaxies are below the evaluation size band so n_eval == 0)
    assert set(pmc["fr_quality"]) >= {"n_eval", "adj_recall_mean",
                                      "edge_len_cv_mean", "radial_p50_mean",
                                      "n_ml_applied"}, pmc
    assert pmc["fr_quality"]["n_eval"] == 0
    assert pmc["anchor_mode"] == "sector" and pmc["fr_norm"] == "p98"
    run_wu("--base", BASE, "run", "layout_global", "--galaxy-tag", "res1_s",
           "--run", "r_b3d")
    run_wu("--base", BASE, "run", "layout_local", "--galaxy-tag", "res1_s",
           "--run", "r_b3d", "--set", "layout_local.jobs=2",
           "--set", "layout_local.anchor_mode=sum",
           "--set", "layout_local.fr_norm=max",
           "--set", "layout_local.fr_mode=flat")
    pmd = json.load(open(os.path.join(BASE, "layout", "r_b3d",
                                      "parallel_meta.json"), encoding="utf-8"))
    assert (pmd["anchor_mode"], pmd["fr_norm"], pmd["fr_mode"]) == \
        ("sum", "max", "flat"), pmd

    # ---- checkpoint repair: after a parallel run + merge, a single-process
    #      `--galaxies all` must see everything done (parallel race regression)
    out_b3c = run_mod("wu.layout.layout_local", "--base", BASE,
                      "--galaxies", "all", "--galaxy-tag", "res1_s",
                      "--run", "r_b3c")
    assert "done: 0 galaxies this run" in out_b3c, out_b3c[-500:]

    # ---- no-op invocation (run complete) must not rebuild anchors and must
    #      still serve preview + merge (lazy-anchor regression)
    run_mod("wu.layout.layout_local", "--base", BASE, "--galaxies", "all",
            "--galaxy-tag", "res1_s", "--run", "r_par", "--preview-galaxy", "0")

    # ---- viewer atlas export
    run_wu("--base", BASE, "run", "publish", "audit_atlas",
           "--galaxy-tag", "res1_s", "--run", "r_main")
    from wu.atlas.query import Atlas
    at_dir = os.path.join(BASE, "atlas")

    def universe():
        with open(os.path.join(at_dir, "universe.json"), encoding="utf-8") as f:
            return json.load(f)
    uni = universe()
    n_art = uni["meta"]["n_articles"]
    assert len(uni["galaxies"]) == G
    assert sum(g["n"] for g in uni["galaxies"]) == n_art
    assert os.path.getsize(os.path.join(at_dir, "stars.bin")) == 8 + 7 * n_art

    # ---- macro label overrides: export must prefer hand-curated labels
    #      (empty labels are ignored; removing the file restores defaults)
    shown = [x["id"] for x in uni["macros"]]
    over = [{"macro_id": shown[0], "label": "テスト銀河団名"}]
    over += [{"macro_id": i, "label": ""} for i in shown[1:]]
    with open(os.path.join(final, "macro_label_overrides.json"), "w",
              encoding="utf-8") as f:
        json.dump({"macros": over}, f, ensure_ascii=False)
    run_wu("--base", BASE, "run", "publish", "--galaxy-tag", "res1_s",
           "--run", "r_main")
    lab2 = [x["label"] for x in universe()["macros"]]
    assert lab2[0] == "テスト銀河団名", lab2
    os.remove(os.path.join(final, "macro_label_overrides.json"))
    run_wu("--base", BASE, "run", "publish", "--galaxy-tag", "res1_s",
           "--run", "r_main")
    lab3 = [x["label"] for x in universe()["macros"]]
    assert lab3 == [x["label"] for x in uni["macros"]]
    # 空 label のオーバーライドは無視される(= 既定導出のまま)
    assert lab2[1:] == lab3[1:]

    # ---- link CONTENT round-trip: star ids must map back to the exact
    #      directed edges and to the galaxy membership (catches
    #      searchsorted-on-permutation class bugs)
    at = Atlas(at_dir)
    ids = np.load(os.path.join(BASE, "parsed", "article_ids.npy"))
    page = np.load(os.path.join(at_dir, "index", "page_id.npy"))
    memb_s = np.load(os.path.join(BASE, "community", "full", "membership_res1_s.npy"))
    assert np.array_equal(np.sort(page), ids)
    assert np.array_equal(memb_s[np.searchsorted(ids, page)], at.galaxy)
    E = np.fromfile(os.path.join(BASE, "graph", "edges_ns0.bin"),
                    dtype=np.int32).reshape(-1, 2)
    exp = {(int(a), int(b)) for a, b in E if a != b}
    got = {(int(page[i]), int(page[j])) for i in range(at.n) for j in at.outs(i)}
    back = {(int(page[j]), int(page[i])) for i in range(at.n) for j in at.ins(i)}
    assert got == exp == back, (len(got), len(exp), len(back))
    # 記事座標も同じ番号で引ける(銀河中心 + 半径 × 相対位置が銀河球の中)
    title_of = dict(zip(*[pq.read_table(os.path.join(BASE, "parsed", "articles.parquet"))
                          .to_pydict()[c] for c in ("page_id", "title")]))
    assert all(at.raw_title(i) == title_of[int(page[i])] for i in range(at.n))

    # purity v2 outputs present with new schema
    pur = pq.read_table(os.path.join(dirs.community, "full", "purity_res1_s.parquet")).to_pydict()
    assert "name" in pur and "top1_share_filt" in pur
    pjson = json.load(open(os.path.join(dirs.community, "full", "purity_res1_s.json"),
                           encoding="utf-8"))
    assert "top1_share_filt" in pjson and "nameable_share_nodes" in pjson

    print("\n*** CATALOG E2E TEST PASSED ***")
    print(f"galaxies={G} macros={len(m['macro_id'])} dust={meta['n_dust']} "
          f"macro_pairs={len(mp['w'])} galaxy_pairs_topK={len(gp['w'])}")
    print(out.strip().splitlines()[-2])


if __name__ == "__main__":
    main()
