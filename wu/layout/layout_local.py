# wu/layout/layout_local.py — 銀河内部のローカルレイアウト(記事座標)
#
# 責務:
# - 銀河ごとに独立したジョブとして記事座標を計算する(バッチ分割・並列・resume 可能):
#   力モデル = igraph FR(3D)の形状 + セクタアンカーバネ(優勢隣接銀河方向、確信度
#   ゲイン)+ rank 成層(外部次数分位で半径目標、内部ハブはコアへ)+ 弾性 prior +
#   ボール内クランプ。FR 正規化はロバスト(重心引き算 + p98 スケール)。
# - run 非依存の重計算は tag 毎に 1 度だけ事前計算して mmap 共有する(local_prep)。
# - 全銀河完了時にシャードから article_positions.parquet へ自動マージし、
#   checkpoint を修復する(完了の正典はシャード実在 = 並列レース対策)。
#
# 注意:
# - 座標はジョブ割当・並列度に依存しない(ビット一致を test_catalog が回帰保証)。
#   並列ランチャ(wu/layout/parallel.py)は本モジュールの CLI を subprocess 起動する。
# - 正準実行は python -m wu run layout_local(= 並列ランチャ経由)。バッチ分割・
#   --prep/--merge-only/--preview-galaxy は本モジュールの CLI
#   (python -m wu.layout.layout_local …)が担う。

"""銀河内(ローカル)記事レイアウト - 独立バッチのジョブ群。

共有事前計算: run 非依存の重い処理は galaxy tag 毎に1回だけ
data/graph/local_prep/<tag>/ へ事前計算し、全ジョブ・全 run が mmap 共有する:

  internal_offs.npy / internal_buf.npy  銀河ごとに集めた銀河内エッジ(端点は
                                        銀河の中での番号)
  near_g.npy / near_w.npy               記事ごとの、リンクの多い隣接銀河の上位 2 つと
                                        エッジ数(無ければ -1 と 0)。セクタアンカーの入力
  ext_deg.npy / int_deg.npy             記事ごとの銀河外・銀河内の次数
  prep_meta.json                        来歴(スキーマ、入力のサイズ+mtime)

run 依存のアンカー方向だけ near_* と銀河の中心から作る。
座標はバッチ分割に対して不変: 銀河毎の数式(FR 形状、アンカーバネ、
弾性 prior、球内クランプ)と全 seed は分割の影響を受けず、ジョブ割当
(id 範囲でも LPT ビンでも)はどの数式にも入らない。

各銀河は完全に独立したジョブであり続ける:
  内部エッジ     -> igraph FR(3D)の形状を銀河球へスケール
                    (n >= --ml-threshold はマルチレベル初期化;
                     重心引き + ロバスト p98 正規化 = --fr-norm)
  セクタアンカー -> 銀河間リンクを持つ記事は、優勢隣接銀河(top-1、2位が
                    遜色なければブレンド)に向き合う球境界側へ引かれる。
                    バネの強さは確信度 = ブレンド隣接への重量シェアに比例し、
                    リンクが分散した記事は内部に留まる
  半径成層       -> 目標半径は外部次数の銀河内ランク分位に追随(スケールフリー)、
                    外部リンクの少ない内部ハブはコア側へ引かれる
  弾性 prior     -> アンカーが形状を曲げる間、FR の内部構造を保つ

モード:
  --prep              事前計算成果物の構築/更新のみ(ランチャがジョブ spawn 前に
                      1回実行; 単一プロセス実行は自動で prep する)
  --galaxies A-B      連続 id 範囲の処理(1バッチジョブ)
  --job-spec FILE     明示的な gid リストの処理(ランチャの LPT ビン)
  --galaxies all      残りの全銀河を処理; 全完了時にマージ
  --merge-only        シャードを article_positions.parquet へマージのみ
                      (走査なし・アンカー計算なし)

入力:
  community/full/membership_<galaxy-tag>.npy
  graph/edges_undirected_unique.bin
  graph/local_prep/<galaxy-tag>/            (欠落/陈旧時は自動作成)
  layout/<run>/galaxy_positions.parquet     (正準の中心 + 半径)

出力(layout/<run>/):
  article_shards/gal_XXXXXX.npy   銀河毎の座標(キャッシュ、削除可)
  layout_local_checkpoint.json    完了銀河リスト(resume / バッチ境界)
  parallel_jobs/job_<k>.gids.txt  ランチャが書く LPT ビン(キャッシュ、削除可)
  article_positions.parquet       マージ済み(page_id, galaxy_id, x, y, z)
  layout_local_meta.json          パラメータ/所要時間(+ 並列テレメトリ)

バッチ実行(並列ランチャが LPT で負荷均衡する):
  python -m wu run layout_local --base data --run <RUN>     (並列、正準)
  python -m wu.layout.layout_local --base data --run <RUN> --galaxies 0-499
"""
from __future__ import annotations

import argparse
import datetime
import os
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np


from ..community.fullgraph import _build_graph, group_internal  # noqa: E402
from ..dumpio import now_iso as _now, read_json, write_json  # noqa: E402,F401
from ..paths import ACTIVE_LAYOUT_RUN, Dirs  # noqa: E402
from ..stats import load_edges_mmap  # noqa: E402

PREP_SCHEMA = 3  # 3: 隣接銀河は上位 2 つだけ、銀河内エッジは銀河の中での番号で持つ
CH = 4_000_000  # edge-scan chunk size


def _fr_unit(n: int, edges_local: np.ndarray, dim: int, seed: int,
             fr_mode: str = "ml", ml_threshold: int = 2000,
             ml_niter: int = 100, stats: dict | None = None,
             fr_norm: str = "p98") -> np.ndarray:
    """単位球へ正規化した FR レイアウト(random.seed により決定的)。

    マルチレベル FR: n >= ml_threshold の銀河は平坦なフォースアニーリングの
    代わりにマルチレベル初期座標を使う: Louvain 縮約 → クラスタ図の重み付き FR
    → 決定的 jitter での成員展開 → その初期座標(igraph `seed` パラメータ)から
    ml_niter 回の FR refine。igraph FR のコストは ~n^1.93 かつ niter に線形なので、
    良初期座標に反復を費やす方が平坦アニールより速く、条件も良い。
    閾値未満の銀河は単一レベルの flat パスに完全一致のまま
    (影響範囲を限定; 銀河の中央値は 279 記事 = 0.18 s)。
    """
    import igraph as ig
    random.seed(seed)
    g = _build_graph(n, edges_local)
    coords = None
    if fr_mode == "ml" and n >= ml_threshold and len(edges_local):
        cl = g.community_multilevel()
        memb = np.asarray(cl.membership, np.int64)
        k = int(memb.max()) + 1
        if 8 <= k < n:
            eu = np.asarray(edges_local, np.int64).reshape(-1, 2)
            cu, cv = memb[eu[:, 0]], memb[eu[:, 1]]
            msk = cu != cv
            keys = cu[msk] * np.int64(k) + cv[msk]
            uniq, cnt = np.unique(keys, return_counts=True)
            ce = [(int(u // k), int(u % k)) for u in uniq]
            random.seed(seed + 1)
            gc = ig.Graph(n=k)
            gc.add_edges(ce)
            gc.es["weight"] = cnt.astype(float).tolist()
            coarse = np.asarray(gc.layout_fruchterman_reingold(
                weights="weight", dim=dim).coords)
            rng = np.random.default_rng(seed + 7)
            init = coarse[memb] + rng.normal(scale=0.02, size=(n, dim))
            random.seed(seed)
            lay = g.layout_fruchterman_reingold(dim=dim, seed=init.tolist(),
                                                niter=ml_niter)
            coords = np.asarray(lay.coords, np.float64)
            if stats is not None:
                stats["ml"] = stats.get("ml", 0) + 1
    if coords is None:
        lay = g.layout_fruchterman_reingold(dim=dim)
        coords = np.asarray(lay.coords, np.float64)
    c = coords
    if fr_norm == "p98":
        # Recentre + robust scale: the plain max-norm lets a single
        # isolated outlier article set the scale (cloud shrank to ~half the
        # ball, off-centre). p98 -> 1.0 with outliers clamped onto
        # the unit ball keeps the body filling the galaxy sphere.
        c = c - c.mean(axis=0)
        r = np.linalg.norm(c, axis=1)
        sc = float(np.percentile(r, 98))
        if sc > 1e-9:
            c = c / sc
            r = r / sc
        over = r > 1.0
        if over.any():
            c[over] /= r[over][:, None]
    else:
        r = np.linalg.norm(c, axis=1)
        m = r.max()
        if m > 1e-9:
            c = c / m
        else:
            rng = np.random.default_rng(seed)
            c = rng.normal(size=(n, dim))
            c /= max(np.linalg.norm(c, axis=1).max(), 1e-9)
    return c


def galaxy_layout_quality(pos: np.ndarray, edges_local: np.ndarray,
                          k: int = 8, n_samples: int = 24, seed: int = 0):
    """銀河内レイアウトの品質: グラフ近傍の空間再現率とエッジ長の分散。
    recall = サンプル記事毎の |空間 top-k ∩ グラフ近傍| / min(k, deg) の平均;
    edge_len_cv = 埋め込みエッジ長の std/mean(低いほどバネ長が均一)。
    測定にはグラフが小さすぎる場合に None を返す。サンプル記事のマスクにより
    コストを O(n^2) の距離行列でなく O(n_samples * E) に保つ。
    """
    n = len(pos)
    if n < 2 * k + 2 or len(edges_local) == 0:
        return None
    eu = np.asarray(edges_local, np.int64).reshape(-1, 2)
    deg = np.bincount(eu.reshape(-1), minlength=n)
    cand = np.flatnonzero(deg >= 2)
    if len(cand) < 4:
        return None
    rng = np.random.default_rng(seed)
    samp = rng.choice(cand, size=min(n_samples, len(cand)), replace=False)
    rec = []
    for s in samp:
        s = int(s)
        msk = (eu[:, 0] == s) | (eu[:, 1] == s)
        eu_s = eu[msk]
        nb = set(np.where(eu_s[:, 0] == s, eu_s[:, 1], eu_s[:, 0]).tolist())
        d = np.linalg.norm(pos - pos[s], axis=1)
        d[s] = np.inf
        top = set(np.argsort(d)[:k].tolist())
        rec.append(len(top & nb) / min(k, len(nb)))
    el = np.linalg.norm(pos[eu[:, 0]] - pos[eu[:, 1]], axis=1)
    mean = float(el.mean())
    return {"adj_recall": round(float(np.mean(rec)), 4),
            "edge_len_cv": round(float(el.std() / mean), 4) if mean > 1e-12 else None}


def _prep_paths(dirs: Dirs, tag: str) -> dict:
    d = dirs.local_prep_dir(tag)
    return {
        "dir": d,
        "offs": d / "internal_offs.npy",
        "buf": d / "internal_buf.npy",
        "near_g": d / "near_g.npy",
        "near_w": d / "near_w.npy",
        "ext": d / "ext_deg.npy",
        "int": d / "int_deg.npy",
        "meta": d / "prep_meta.json",
    }


def _edges_path(dirs: Dirs) -> str:
    return os.path.join(dirs.graph, "edges_undirected_unique.bin")


def _source_stamp(memb_path: str, edges_path: str) -> dict:
    out = {}
    for p in (memb_path, edges_path):
        st = os.stat(p)
        out[os.path.basename(p)] = [st.st_size, st.st_mtime_ns]
    return out


def prep_is_fresh(pp: dict, memb_path: str, edges_path: str) -> bool:
    """事前計算成果物が存在し、記録された入力が現在の入力と一致するか。"""
    if not pp["meta"].exists():
        return False
    for k in ("offs", "buf", "near_g", "near_w", "ext", "int"):
        if not pp[k].exists():
            return False
    meta = read_json(pp["meta"], {}) or {}
    return (meta.get("schema") == PREP_SCHEMA
            and meta.get("sources") == _source_stamp(memb_path, edges_path))


TOP_W = (1 << 22) - 1    # 1 つの記事から 1 つの銀河へのエッジ数の上限(銀河の記事数以下)


def _top_neighbours(keys: np.ndarray, n: int, G: int, rows: int = 200_000):
    """整列した「記事 × G + 相手の銀河」の列 → (上位 2 つの銀河, そのエッジ数, 記事ごとの合計)。

    エッジ数の多い順、同数なら銀河番号の小さい順。記事 rows 件ずつ数える。
    """
    if G > 1 << 20:
        raise RuntimeError(f"銀河が多すぎます({G:,} > {1 << 20:,})")
    near_g = np.full((n, 2), -1, np.int32)
    near_w = np.zeros((n, 2), np.int32)
    total = np.zeros(n, np.int32)
    for s in range(0, n, rows):
        a, b = np.searchsorted(keys, [s * G, min(n, s + rows) * G])
        if a == b:
            continue
        part = keys[a:b]
        first = np.flatnonzero(np.append(True, part[1:] != part[:-1]))
        w = np.diff(np.append(first, len(part)))
        u, g = np.divmod(part[first], G)
        # (記事, エッジ数の多い順, 銀河番号)を 1 つの整数に詰めて並べる(18 + 22 + 20 bit 以内)
        key = ((u - s) << 42) | ((TOP_W - w) << 20) | g
        key.sort()
        u, w, g = (key >> 42) + s, TOP_W - ((key >> 20) & TOP_W), key & ((1 << 20) - 1)
        head = np.flatnonzero(np.append(True, u[1:] != u[:-1]))
        near_g[u[head], 0], near_w[u[head], 0] = g[head], w[head]
        second = head[np.diff(np.append(head, len(u))) > 1] + 1
        near_g[u[second], 1], near_w[u[second], 1] = g[second], w[second]
        total[u[head]] = np.add.reduceat(w, head)
    return near_g, near_w, total


def cmd_prep(dirs: Dirs, tag: str, memb_path: str, edges_path: str) -> dict:
    """銀河内エッジの集約と、記事ごとの隣接銀河(上位 2 つ)の集計を tag 毎に1回だけ行う。"""
    t0 = time.time()
    pp = _prep_paths(dirs, tag)
    if prep_is_fresh(pp, memb_path, edges_path):
        meta = read_json(pp["meta"], {}) or {}
        print(f"[prep] {tag}: fresh "
              f"({meta.get('n_internal_edges', 0):,} internal edges) -> {pp['dir']}")
        return meta
    os.makedirs(pp["dir"], exist_ok=True)
    memb = np.load(memb_path)
    n = len(memb)
    G = int(memb.max()) + 1
    E = load_edges_mmap(edges_path)

    offs, buf = group_internal(E, memb, G, CH)
    np.save(pp["offs"], offs)
    np.save(pp["buf"], buf)
    n_int = len(buf)
    del buf
    print(f"  prep: internal edges {n_int:,} ({time.time() - t0:.0f}s)", flush=True)

    # ---- 銀河をまたぐ辺の (記事, 相手の銀河)。両端ぶん
    keys = np.empty(2 * (len(E) - n_int), np.int64)
    deg = np.zeros(n, np.int64)
    k = 0
    for i in range(0, len(E), CH):
        blk = np.asarray(E[i:i + CH])
        deg += np.bincount(blk.ravel(), minlength=n)
        g = memb.take(blk)
        at = g[:, 0] != g[:, 1]
        for a, b in ((0, 1), (1, 0)):
            u = blk[at, a].astype(np.int64)
            keys[k:k + len(u)] = u * G + g[at, b]
            k += len(u)
    assert k == len(keys)
    keys.sort()
    near_g, near_w, ext = _top_neighbours(keys, n, G)
    del keys
    int_deg = (deg - ext).astype(np.int32)
    np.save(pp["near_g"], near_g)
    np.save(pp["near_w"], near_w)
    np.save(pp["ext"], ext)
    np.save(pp["int"], int_deg)
    meta = {"schema": PREP_SCHEMA, "generated_at": _now(), "tag": tag,
            "n_articles": n, "n_galaxies": G,
            "n_internal_edges": n_int,
            "sources": _source_stamp(memb_path, edges_path),
            "secs": round(time.time() - t0, 1)}
    write_json(pp["meta"], meta)
    print(f"[prep] {tag}: {n_int:,} internal edges ({meta['secs']}s) -> {pp['dir']}")
    return meta


def ensure_prep(dirs: Dirs, tag: str, memb_path: str, edges_path: str,
                auto: bool = True) -> dict:
    """prep のパスを返す。auto(単一プロセス)時は欠落/陈旧なら構築する。"""
    pp = _prep_paths(dirs, tag)
    if not prep_is_fresh(pp, memb_path, edges_path):
        if not auto:
            raise RuntimeError(
                f"prep artifacts missing/stale for tag {tag!r}; run "
                f"`layout_local.py --prep --galaxy-tag {tag}` first "
                f"(the parallel launcher does this automatically)")
        cmd_prep(dirs, tag, memb_path, edges_path)
    return pp


def load_prep(pp: dict) -> dict:
    """共有 prep 成果物をメモリマップする(読み取り専用、ジョブ間ゼロコピー)。"""
    return {
        "offs": np.load(pp["offs"], mmap_mode="r"),
        "buf": np.load(pp["buf"], mmap_mode="r"),
        "near_g": np.load(pp["near_g"], mmap_mode="r"),
        "near_w": np.load(pp["near_w"], mmap_mode="r"),
        "ext": np.load(pp["ext"], mmap_mode="r"),
        "int": np.load(pp["int"], mmap_mode="r"),
    }


def build_anchors(E, memb: np.ndarray, centers: np.ndarray) -> np.ndarray:
    """記事毎のアンカーベクトル = 銀河をまたぐ全リンクの、相手の銀河への単位ベクトルの総和。"""
    n = len(memb)
    anchor = np.zeros((n, 3), np.float64)
    for i in range(0, len(E), CH):
        blk = np.asarray(E[i:i + CH])
        g = memb.take(blk)
        at = g[:, 0] != g[:, 1]
        blk, g = blk[at], g[at]
        d = centers[g[:, 1]] - centers[g[:, 0]]
        d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)
        for dim in range(3):
            anchor[:, dim] += (np.bincount(blk[:, 0], weights=d[:, dim], minlength=n)
                               - np.bincount(blk[:, 1], weights=d[:, dim], minlength=n))
    return anchor


def build_anchor_dirs(prep: dict, memb: np.ndarray, centers: np.ndarray,
                      n: int, ratio: float = 0.5):
    """セクタアンカー: 記事毎の「優勢隣接銀河」の方向。

    (dir, conf) を返す。dir = top-1 隣接銀河への単位ベクトルで、
    w2 >= ratio*w1 のときは top-2 とブレンドする(2 銀河に跨る記事は
    その間に座る); conf = ブレンドした隣接が担う、その記事のクロスエッジ
    重量のシェア = バネの強さ(リンクが分散した「コスモポリタン」記事は
    弱い引きで内部に留まる)。「全クロスリンクの単位ベクトル総和」方式
    (--anchor-mode sum として保持)では逆向きリンクが相殺し、多方向の記事が
    アンカーを完全に失う問題を解決する。
    """
    dirv = np.zeros((n, 3))
    conf = np.zeros(n)
    near_g, near_w = np.asarray(prep["near_g"]), np.asarray(prep["near_w"])
    u1 = np.flatnonzero(near_g[:, 0] >= 0)
    g1, g2 = near_g[u1, 0], near_g[u1, 1]
    w1, w2 = near_w[u1].astype(np.float64).T
    own = memb[u1]
    d1 = centers[g1] - centers[own]
    d1 /= np.maximum(np.linalg.norm(d1, axis=1, keepdims=True), 1e-9)
    blend = (g2 >= 0) & (w2 >= ratio * w1)
    d2 = centers[g2] - centers[own]
    d2 /= np.maximum(np.linalg.norm(d2, axis=1, keepdims=True), 1e-9)
    vec = w1[:, None] * d1 + np.where(blend[:, None], w2[:, None] * d2, 0.0)
    vec /= np.maximum(np.linalg.norm(vec, axis=1, keepdims=True), 1e-9)
    dirv[u1] = vec
    used = w1 + np.where(blend, w2, 0.0)
    extd = np.asarray(prep["ext"], np.float64)
    conf[u1] = used / np.maximum(extd[u1], 1.0)
    return dirv, conf


def run_anchors(prep: dict, edges_path: str, memb: np.ndarray, centers: np.ndarray,
                mode: str, ratio: float) -> dict:
    """この座標 run のアンカー(全記事ぶん)。銀河中心に依存するので run ごとに作る。"""
    if mode == "sector":
        dirv, conf = build_anchor_dirs(prep, memb, centers, len(memb), ratio=ratio)
        return {"dir": dirv, "conf": conf}
    return {"sum": build_anchors(load_edges_mmap(edges_path), memb, centers)}


def _shared_anchor(job_spec: str, key: str) -> str:
    """並列ランチャが 1 度だけ作り、全ジョブがメモリマップするアンカーのパス。"""
    return os.path.join(os.path.dirname(job_spec), f"anchor_{key}.npy")


def load_centers(lay_dir: str):
    """銀河の (中心, 半径)。"""
    import pyarrow.parquet as pq
    gpos = pq.read_table(os.path.join(lay_dir, "galaxy_positions.parquet")).to_pydict()
    return (np.stack([gpos["x"], gpos["y"], gpos["z"]], axis=1).astype(np.float64),
            np.asarray(gpos["radius"], np.float64))


def share_anchors(dirs: Dirs, tag: str, lay_dir: str, par_dir: str, mode: str,
                  ratio: float) -> None:
    """アンカーを作ってジョブのディレクトリへ置く。

    全記事ぶんの計算なので、ジョブごとに作ると時間もメモリもジョブ数倍になる。
    """
    memb = np.load(dirs.community_full / f"membership_{tag}.npy")
    centers, _ = load_centers(lay_dir)
    for k, v in run_anchors(load_prep(_prep_paths(dirs, tag)), _edges_path(dirs), memb,
                            centers, mode, ratio).items():
        np.save(_shared_anchor(os.path.join(par_dir, "x"), k), v)


def _rank_quantile(v: np.ndarray) -> np.ndarray:
    """銀河内ランク分位 [0, 1](銀河サイズに対してスケールフリー。
    固定の ext/20 飽和の置き換え)。"""
    n = len(v)
    if n < 2:
        return np.zeros(n)
    idx = np.argsort(v, kind="stable")
    q = np.empty(n)
    q[idx] = np.arange(n) / (n - 1)
    return q


def cmd_merge(dirs: Dirs, lay_dir: str, memb: np.ndarray, n: int, G: int):
    """銀河毎のシャードを article_positions.parquet へマージする(走査なし)。

    done チェックポイントの修復(REPAIR)も行う: 並列ジョブはチェックポイントを
    共有しない(上書きがレースするため)、よって {本体チェックポイント、
    ジョブ meta の done リスト、シャードファイルが存在する銀河} の和集合が
    真実である。シャードの実在が最優先の根拠: シャードはその銀河の完了後に
    だけ書かれる。
    """
    shard_dir = os.path.join(lay_dir, "article_shards")
    ck_path = os.path.join(lay_dir, "layout_local_checkpoint.json")
    ck = read_json(ck_path, {}) or {"done": {}}
    done = set(int(x) for x in ck.get("done", []))
    pj = os.path.join(lay_dir, "parallel_jobs")
    if os.path.isdir(pj):
        for fn in os.listdir(pj):
            if fn.endswith(".meta.json"):
                jm = read_json(os.path.join(pj, fn), {}) or {}
                done.update(int(x) for x in jm.get("done", []))
    if os.path.isdir(shard_dir):
        for fn in os.listdir(shard_dir):
            if fn.startswith("gal_") and fn.endswith(".npy"):
                done.add(int(fn[4:10]))
    done = sorted(x for x in done if 0 <= x < G)
    if len(done) != len(ck.get("done", [])):
        write_json(ck_path, {"done": done})
        print(f"[local] checkpoint repaired: {len(ck.get('done', []))} -> "
              f"{len(done)} done")
    order = np.argsort(memb, kind="stable")
    starts = np.searchsorted(memb[order], np.arange(G), side="left")
    ends = np.searchsorted(memb[order], np.arange(G), side="right")
    article_ids = np.load(dirs.article_ids)
    P = np.empty((n, 3), np.float32)
    some = np.flatnonzero(ends > starts)
    # 書いた直後の小さなファイルは、開くたびに(ウイルス検査などで)待たされるので並べて読む
    with ThreadPoolExecutor(16) as pool:
        shards = pool.map(np.load, [os.path.join(shard_dir, f"gal_{g:06d}.npy") for g in some])
        for g, sh in zip(some, shards):
            P[order[starts[g]:ends[g]]] = sh
    import pyarrow as pa
    import pyarrow.parquet as pq
    pq.write_table(pa.table({
        "idx": pa.array(np.arange(n, dtype=np.int32)),
        "page_id": pa.array(article_ids),
        "galaxy_id": pa.array(memb),
        "x": pa.array(P[:, 0]), "y": pa.array(P[:, 1]), "z": pa.array(P[:, 2]),
    }), os.path.join(lay_dir, "article_positions.parquet"), compression="zstd")
    print(f"[local] merged {n:,} article positions -> "
          f"{os.path.join(lay_dir, 'article_positions.parquet')}")


def _build_parser():
    """モジュール CLI の引数解析器(バッチ分割・preview・job-spec 起動用)。

    既定値は wu/stages/layout.py の Param 宣言と一致させること
    (test_pipeline_core のドリフト防止検査が照合する)。
    """
    ap = argparse.ArgumentParser(prog="python -m wu.layout.layout_local")
    ap.add_argument("--base", default="data")
    ap.add_argument("--galaxy-tag", default="res1_sub")
    ap.add_argument("--run", default=ACTIVE_LAYOUT_RUN,
                    help="layout run name under data/layout "
                         "(default: wu.paths.ACTIVE_LAYOUT_RUN)")
    ap.add_argument("--galaxies", default="all",
                    help="'all' or 'A-B' inclusive id range (one batch job)")
    ap.add_argument("--job-spec", default=None,
                    help="path to a launcher-written gid list (LPT bin); "
                         "overrides --galaxies")
    ap.add_argument("--prep", action="store_true",
                    help="build/refresh the shared prep artifacts and exit")
    ap.add_argument("--merge-only", action="store_true",
                    help="merge existing shards into article_positions.parquet "
                         "and exit (no edge scans, no anchor computation)")
    ap.add_argument("--fr-mode", default="ml", choices=["ml", "flat"],
                    help="ml = multilevel-seeded FR for galaxies with n >= "
                         "--ml-threshold (default); flat = single-level FR "
                         "(comparison arm)")
    ap.add_argument("--ml-threshold", type=int, default=2000,
                    help="article count where the multilevel FR kicks in "
                         "(smaller galaxies keep the exact flat path)")
    ap.add_argument("--ml-niter", type=int, default=100,
                    help="FR refine iterations on top of the multilevel seed "
                         "(the flat path keeps igraph's default 500)")
    ap.add_argument("--anchor-mode", default="sector", choices=["sector", "sum"],
                    help="sector = dominant-neighbour sector direction with "
                         "confidence-scaled gain (default); sum = summed-unit-"
                         "vector anchor (comparison arm)")
    ap.add_argument("--fr-norm", default="p98", choices=["p98", "max"],
                    help="p98 = recentred + robust p98 scale with outlier clamp "
                         "(default); max = max-norm (comparison arm)")
    ap.add_argument("--sector-ratio", type=float, default=0.5,
                    help="blend the top-2 neighbour direction when w2 >= ratio*w1")
    ap.add_argument("--iters", type=int, default=40)
    ap.add_argument("--kappa", type=float, default=0.05, help="anchor pull gain")
    ap.add_argument("--lam", type=float, default=0.06, help="elastic prior gain")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--preview-galaxy", type=int, default=None,
                    help="after the run, render a 3-view scatter of this galaxy's "
                         "article shard (layout/<run>/preview_galaxy_<id>.png)")
    return ap


def main(a=None):
    # a=None のときだけ CLI 引数を解析する(モジュール CLI 起動 = バッチ/
    # preview/job-spec)。ステージからは Namespace を注入して呼ぶ
    # (= 引数解析と処理本体の分離)。
    if a is None:
        a = _build_parser().parse_args()
    dirs = Dirs(a.base)
    lay_dir = str(dirs.layout_run(a.run))
    gpos_path = os.path.join(lay_dir, "galaxy_positions.parquet")
    if not a.prep and not os.path.exists(gpos_path):
        sys.exit(f"[local] {gpos_path} not found: run "
                 f"`python -m wu run layout_global --base {a.base} "
                 f"--run {a.run}` first (the local layout needs this run's "
                 f"galaxy centers/radii)")
    shard_dir = os.path.join(lay_dir, "article_shards")
    os.makedirs(shard_dir, exist_ok=True)
    t0 = time.time()

    memb_path = str(dirs.community_full / f"membership_{a.galaxy_tag}.npy")
    edges_path = _edges_path(dirs)
    memb = np.load(memb_path)
    n = len(memb)
    G = int(memb.max()) + 1

    if a.prep:
        cmd_prep(dirs, a.galaxy_tag, memb_path, edges_path)
        return

    pp = ensure_prep(dirs, a.galaxy_tag, memb_path, edges_path,
                     auto=not bool(a.job_spec))
    prep = load_prep(pp)

    if a.merge_only:
        cmd_merge(dirs, lay_dir, memb, n, G)
        meta = {"generated_at": _now(), "galaxy_tag": a.galaxy_tag,
                "run": a.run, "mode": "merge-only", "n_galaxies": G,
                "secs": round(time.time() - t0, 1)}
        par = os.path.join(lay_dir, "parallel_meta.json")
        if os.path.exists(par):
            meta["parallel"] = read_json(par, {})
        write_json(os.path.join(lay_dir, "layout_local_meta.json"), meta)
        return

    centers, radii = load_centers(lay_dir)

    offs = np.asarray(prep["offs"])
    buf = prep["buf"]

    # ---- galaxy list for this job
    if a.job_spec:
        gids = np.loadtxt(a.job_spec, dtype=np.int64, ndmin=1)
        glo, ghi = int(gids.min()), int(gids.max())
        selected = set(int(x) for x in gids)
    elif a.galaxies == "all":
        glo, ghi = 0, G - 1
        selected = None
    else:
        lo, hi = a.galaxies.split("-")
        glo, ghi = max(0, int(lo)), min(G - 1, int(hi))
        selected = None

    ck_path = os.path.join(lay_dir, "layout_local_checkpoint.json")
    ck = read_json(ck_path, {}) or {"done": {}}
    done = set(int(k) for k in ck["done"])

    # ---- run-dependent anchors, lazily: a no-op invocation (everything done,
    #      e.g. preview-only) must not pay the multi-second anchor rebuild
    to_do = sum(1 for x in range(glo, ghi + 1)
                if x not in done and (selected is None or x in selected))
    anchor = anchor_dir = anchor_conf = ext_deg = int_deg = None
    anchor_secs = 0.0
    if to_do:
        ta = time.time()
        ext_deg = np.asarray(prep["ext"])
        int_deg = np.asarray(prep["int"])
        if a.job_spec:
            anchors = {k: np.load(_shared_anchor(a.job_spec, k), mmap_mode="r")
                       for k in (("dir", "conf") if a.anchor_mode == "sector" else ("sum",))}
        else:
            anchors = run_anchors(prep, edges_path, memb, centers, a.anchor_mode,
                                  a.sector_ratio)
        anchor, anchor_dir, anchor_conf = (anchors.get(k) for k in ("sum", "dir", "conf"))
        anchor_secs = round(time.time() - ta, 1)
        print(f"[local] {a.anchor_mode} anchors in {anchor_secs}s", flush=True)

    # parallel jobs report progress/telemetry through side files (their stdout
    # belongs to a log file; the launcher polls the .progress line)
    prog_path = job_meta_path = None
    if a.job_spec:
        stem = (a.job_spec[:-len(".gids.txt")]
                if a.job_spec.endswith(".gids.txt") else a.job_spec)
        prog_path = stem + ".progress"
        job_meta_path = stem + ".meta.json"
    job_total = sum(1 for x in range(glo, ghi + 1)
                    if x not in done and (selected is None or x in selected))

    order = np.argsort(memb, kind="stable")
    starts = np.searchsorted(memb[order], np.arange(G), side="left")
    ends = np.searchsorted(memb[order], np.arange(G), side="right")
    times = []
    n_done = 0
    fr_stats = {"ml": 0}
    q_rec, q_cv, q_rad, q_n = [], [], [], 0
    skipped = sum(1 for x in range(glo, ghi + 1)
                  if x in done and (selected is None or x in selected))
    print(f"[local] range {glo}-{ghi}: {skipped} already done (resume), "
          f"to process", flush=True)
    for g in range(glo, ghi + 1):
        if g in done or (selected is not None and g not in selected):
            continue
        members = order[starts[g]:ends[g]]
        ng = len(members)
        if ng == 0:
            done.add(g)
            continue
        tg = time.time()
        R = float(radii[g])
        if ng == 1:
            pos_g = np.zeros((1, 3))
        else:
            loc = np.asarray(buf[offs[g]:offs[g + 1]], np.int32)
            fr = _fr_unit(ng, loc, 3, a.seed + g, fr_mode=a.fr_mode,
                          ml_threshold=a.ml_threshold, ml_niter=a.ml_niter,
                          stats=fr_stats, fr_norm=a.fr_norm)
            pos_g = fr * (R * 0.92)
            ext_m = ext_deg[members].astype(np.float64)
            if a.anchor_mode == "sector":
                # sector direction + confidence gain; rank-quantile radial
                # band + hub-core correction (scale-free per galaxy)
                av = anchor_dir[members]
                cf = anchor_conf[members]
                has = cf > 1e-9
                q_ext = _rank_quantile(ext_m)
                q_int = _rank_quantile(int_deg[members].astype(np.float64))
                tgt_r = R * (0.35 + 0.65 * q_ext)
                core = (q_int > 0.9) & (q_ext < 0.5)
                tgt_r[core] *= 0.6
                target = av * tgt_r[:, None]
                gain = np.zeros(ng)
                gain[has] = a.kappa * cf[has]
            else:
                # comparison arm: summed-unit-vector anchor + fixed /20 band
                av = anchor[members]
                avn = np.linalg.norm(av, axis=1)
                has = avn > 1e-9
                av_unit = np.zeros_like(av)
                av_unit[has] = av[has] / avn[has][:, None]
                # boundary radius per article: more external links -> surface
                tgt_r = R * (0.55 + 0.45 * np.clip(ext_m / 20.0, 0, 1))
                target = av_unit * tgt_r[:, None]
                gain = np.zeros(ng)
                gain[has] = a.kappa
            for _ in range(a.iters):
                pull = np.zeros_like(pos_g)
                pull[has] = gain[has][:, None] * (target[has] - pos_g[has])
                prior = a.lam * (fr * (R * 0.92) - pos_g)
                pos_g = pos_g + pull + prior
                rg = np.linalg.norm(pos_g, axis=1)
                over = rg > R
                if over.any():
                    pos_g[over] *= (R / rg[over])[:, None]
        if 200 <= ng <= 20000 and q_n < 60:
            q = galaxy_layout_quality(pos_g, loc)
            if q:
                q_rec.append(q["adj_recall"])
                if q["edge_len_cv"] is not None:
                    q_cv.append(q["edge_len_cv"])
                q_rad.append(float(np.median(np.linalg.norm(pos_g, axis=1)) / R))
                q_n += 1
        np.save(os.path.join(shard_dir, f"gal_{g:06d}.npy"),
                (centers[g] + pos_g).astype(np.float32))
        done.add(g)
        n_done += 1
        dt = time.time() - tg
        times.append(dt)
        print(f"  g={g} n={ng:,} e={int(offs[g + 1] - offs[g]):,} {dt:.2f}s",
              flush=True)
        if prog_path and (n_done % 5 == 0 or n_done == job_total):
            el = time.time() - t0
            mean = float(np.mean(times))
            with open(prog_path, "w", encoding="utf-8") as fh:
                fh.write(f"{n_done} {job_total} {el:.1f} "
                         f"{mean * (job_total - n_done):.1f}\n")
        if n_done % 50 == 0:
            if a.job_spec is None:
                write_json(ck_path, {"done": sorted(done)})
            else:
                write_json(job_meta_path, {
                    "n_done": n_done, "wall_secs": round(time.time() - t0, 1),
                    "per_galaxy_secs": sorted(round(t, 4) for t in times),
                    "done": sorted(done)})
            el = time.time() - t0
            mean = float(np.mean(times))
            rem = sum(1 for x in range(g + 1, ghi + 1)
                      if x not in done and (selected is None or x in selected))
            print(f"[local] {len(done):,}/{G:,} done ({n_done} this run), "
                  f"elapsed {el / 60:.1f}m, eta {mean * rem / 60:.1f}m "
                  f"(mean {mean:.2f}s/galaxy)", flush=True)
    if a.job_spec is None:
        write_json(ck_path, {"done": sorted(done)})

    # ---- optional single-galaxy preview
    if a.preview_galaxy is not None:
        g = a.preview_galaxy
        shp = os.path.join(shard_dir, f"gal_{g:06d}.npy")
        if not os.path.exists(shp):
            print(f"[local] preview: shard for galaxy {g} not found "
                  f"(run with --galaxies covering it)")
        else:
            P = np.load(shp).astype(np.float64)
            c = centers[g]
            R = float(radii[g])
            rel = P - c
            r = np.linalg.norm(rel, axis=1)
            print(f"[local] preview galaxy {g}: n={len(P)} R={R:.1f} "
                  f"r/R p50={np.percentile(r / max(R, 1e-9), 50):.2f} "
                  f"p95={np.percentile(r / max(R, 1e-9), 95):.2f} "
                  f"max={r.max() / max(R, 1e-9):.2f}")
            try:
                import matplotlib
                matplotlib.use("Agg")
                import matplotlib.pyplot as plt
                fig, axes = plt.subplots(1, 3, figsize=(15, 5.2), facecolor="black")
                for ax, (i1, i2, nm) in zip(axes, [(0, 1, "xy"), (0, 2, "xz"),
                                                   (1, 2, "yz")]):
                    ax.set_facecolor("black")
                    ax.scatter(rel[:, i1], rel[:, i2], s=1.2, c="#9ecbff",
                               alpha=0.8, linewidths=0)
                    ax.add_patch(plt.Circle((0, 0), R, fill=False, ec="#555555",
                                            lw=0.8))
                    ax.set_aspect("equal")
                    ax.axis("off")
                    ax.set_title(f"{nm}  (ball R={R:.0f})", color="#888888",
                                 fontsize=9)
                fig.suptitle(f"galaxy {g}: article layout (n={len(P)})",
                               color="white", fontsize=10)
                fig.tight_layout()
                fp = os.path.join(lay_dir, f"preview_galaxy_{g}.png")
                fig.savefig(fp, dpi=120, facecolor="black")
                plt.close(fig)
                print(f"[local] preview -> {fp}")
            except Exception as e:  # previews optional
                print(f"[local] preview skipped: {e}")

    # ---- merge when complete (any single-process invocation triggers it once
    #      every galaxy is done; parallel jobs skip it and the launcher merges
    #      via --merge-only)
    merged = None
    if a.job_spec is None and len(done) >= G:
        cmd_merge(dirs, lay_dir, memb, n, G)
        merged = "article_positions.parquet"
    meta = {"generated_at": _now(), "galaxy_tag": a.galaxy_tag, "run": a.run,
            "galaxies_range": [glo, ghi],
            "job_spec": os.path.basename(a.job_spec) if a.job_spec else None,
            "n_done_this_run": n_done, "n_done_total": len(done),
            "n_galaxies": G,
            "params": {"iters": a.iters, "kappa": a.kappa, "lam": a.lam,
                       "seed": a.seed, "fr_mode": a.fr_mode,
                       "ml_threshold": a.ml_threshold,
                       "ml_niter": a.ml_niter,
                       "anchor_mode": a.anchor_mode, "fr_norm": a.fr_norm,
                       "sector_ratio": a.sector_ratio},
            "fr_quality": {
                "n_eval": q_n,
                "adj_recall_mean": round(float(np.mean(q_rec)), 4) if q_rec else None,
                "edge_len_cv_mean": round(float(np.mean(q_cv)), 4) if q_cv else None,
                "radial_p50_mean": round(float(np.mean(q_rad)), 4) if q_rad else None,
                "n_ml_applied": fr_stats["ml"]},
            "prep": {"dir": str(pp["dir"]), "anchor_secs": anchor_secs},
            "secs": round(time.time() - t0, 1)}
    if times:
        tt = np.array(times)
        meta["per_galaxy_secs"] = {"p50": round(float(np.percentile(tt, 50)), 4),
                                   "p95": round(float(np.percentile(tt, 95)), 4),
                                   "max": round(float(tt.max()), 4)}
    if merged:
        meta["merged"] = merged
    if n_done == 0:
        # preview-only / no-op invocations must not erase the parallel telemetry
        par = os.path.join(lay_dir, "parallel_meta.json")
        if os.path.exists(par):
            meta["parallel"] = read_json(par, {})
    if job_meta_path and times:
        write_json(job_meta_path, {
            "n_done": n_done, "wall_secs": round(time.time() - t0, 1),
            "per_galaxy_secs": sorted(round(t, 4) for t in times),
            # job-level quality sums; the launcher averages them into
            # parallel_meta.fr_quality (single-process runs write fr_quality
            # directly, parallel jobs used to lose it entirely)
            "done": sorted(done),
            "fr_quality": {"n_eval": q_n,
                           "adj_recall_sum": round(float(sum(q_rec)), 4),
                           "edge_len_cv_sum": round(float(sum(q_cv)), 4),
                           "n_cv": len(q_cv),
                           "radial_sum": round(float(sum(q_rad)), 4),
                           "n_ml_applied": fr_stats["ml"]}})
    # parallel jobs skip the run meta write (the launcher's --merge-only owns it)
    if a.job_spec is None:
        write_json(os.path.join(lay_dir, "layout_local_meta.json"), meta)
    el = time.time() - t0
    rem_all = G - len(done)
    eta = (float(np.mean(times)) * rem_all / 60) if times and rem_all else 0.0
    if q_rec:
        cv = f"{np.mean(q_cv):.3f}" if q_cv else "n/a"
        rad = f"{np.mean(q_rad):.3f}" if q_rad else "n/a"
        print(f"[local] fr_quality: mode={a.fr_mode} anchor={a.anchor_mode} "
              f"norm={a.fr_norm} ml_applied={fr_stats['ml']} "
              f"adj_recall={np.mean(q_rec):.3f} edge_cv={cv} radial_p50={rad} "
              f"(n_eval={q_n})")
    print(f"[local] done: {n_done} galaxies this run, {len(done):,}/{G:,} total "
          f"({meta['secs']}s"
          + (f", per-galaxy p50={meta['per_galaxy_secs']['p50']}s"
             if times and "per_galaxy_secs" in meta else "")
          + (f", remaining {rem_all:,} galaxies ~{eta:.0f}m at this pace"
             if rem_all else ", ALL COMPLETE") + ")")


if __name__ == "__main__":
    main()
