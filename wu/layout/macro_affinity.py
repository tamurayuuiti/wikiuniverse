# wu/layout/macro_affinity.py — 銀河団の「意味の近さ」に基づく配置
#
# 責務:
# - 銀河団間リンクを規模補正した親和度(期待値比)へ直し、「縁つづきの分野ほど
#   表面どうしが近い」目標距離を解く(応力最小化 + 重なり罰則 + 弱い円盤化)。
# - 配置品質 affinity_recall(親和度上位の相手が実際に近くにある割合)の計測。
#
# 注意:
# - 生のリンク数は規模にほぼ比例する。そのまま引力に使うと全銀河団が最大の
#   銀河団へ引かれ、「近い = 関係が深い」が成り立たない(FR 腕の実測で
#   偶然並み)。必ず affinity() を通した値で比較・配置すること。
# - 距離は中心間ではなく表面間で扱う(半径差が 100 倍以上あるため)。
# - 決定的: 初期値は seed からのみ導き、複数初期値の最小損失解を採用する。

from __future__ import annotations

import numpy as np

# 表面間の目標距離の幅(R_TOTAL=1000 のスケール)。
GAP = 1400.0
# 円盤化の強さ(z^2 罰則)。0 で等方、大きいほど平たいが近接の保持が落ちる。
FLATTEN = 1e-5


def affinity(n: int, edges, weights, prior: float = 50.0) -> np.ndarray:
    """規模補正した親和度行列(実リンク数 / 規模から期待されるリンク数)。

    prior は極小銀河団の数本のリンクが過大評価されるのを防ぐ縮約項。
    """
    W = np.zeros((n, n), np.float64)
    for (u, v), w in zip(edges, weights):
        W[int(u), int(v)] += float(w)
        W[int(v), int(u)] += float(w)
    np.fill_diagonal(W, 0.0)
    d = W.sum(axis=1)
    if d.sum() <= 0:
        return W
    return W / (np.outer(d, d) / d.sum() + prior)


def affinity_recall(centers: np.ndarray, radii: np.ndarray, aff: np.ndarray,
                    k: int = 5) -> float | None:
    """親和度上位 k の相手が、表面距離の近い k 個に含まれる割合の平均。"""
    n = len(centers)
    if n < 3:
        return None
    D = np.linalg.norm(centers[:, None] - centers[None], axis=2)
    D = D - (radii[:, None] + radii[None])
    np.fill_diagonal(D, np.inf)
    hits = []
    for i in range(n):
        kk = min(k, int((aff[i] > 0).sum()), n - 1)
        if kk < 1:
            continue
        want = set(np.argsort(-aff[i], kind="stable")[:kk].tolist())
        near = set(np.argsort(D[i], kind="stable")[:kk].tolist())
        hits.append(len(want & near) / kk)
    return float(np.mean(hits)) if hits else None


def place(radii: np.ndarray, aff: np.ndarray, seed: int, starts: int = 24,
          gap: float = GAP, flatten: float = FLATTEN) -> np.ndarray:
    """銀河団の中心座標 (n,3) を返す(重なりは罰則でほぼ解消済み)。"""
    from scipy.optimize import minimize

    n = len(radii)
    if n <= 1:
        return np.zeros((n, 3))
    iu, ju = np.triu_indices(n, 1)
    M = aff.copy()
    np.fill_diagonal(M, -1.0)
    rk = np.argsort(np.argsort(-M, axis=1, kind="stable"), axis=1,
                    kind="stable").astype(np.float64)
    # 片方だけでも相手を強く必要としていれば近づける(小さい分野が親分野へ寄る)。
    q = (0.9 * np.minimum(rk, rk.T) + 0.1 * (rk + rk.T) / 2)[iu, ju] / n
    contact = (radii[iu] + radii[ju]) * 1.04
    target = contact + 0.014 * gap + gap * np.sqrt(q)
    w = np.exp(-3 * q) / target ** 2

    def loss(x, pen):
        P = x.reshape(n, 3)
        v = P[iu] - P[ju]
        d = np.linalg.norm(v, axis=1) + 1e-9
        e = d - target
        o = np.maximum(contact - d, 0.0)
        g = ((2 * w * e - 2 * pen * o) / d)[:, None] * v
        grad = np.zeros((n, 3))
        np.add.at(grad, iu, g)
        np.add.at(grad, ju, -g)
        grad[:, 2] += 2 * flatten * P[:, 2]
        f = (w * e * e).sum() + pen * (o * o).sum() \
            + flatten * (P[:, 2] ** 2).sum()
        return f, grad.ravel()

    best, best_f = None, np.inf
    for s in range(max(1, starts)):
        x = np.random.default_rng(seed + s).normal(0, 400, n * 3)
        for pen in (0.0, 1e-6, 1e-5, 1e-4, 1e-3):  # 位相を先に解き、後から離す
            r = minimize(loss, x, args=(pen,), jac=True, method="L-BFGS-B",
                         options={"maxiter": 300})
            x = r.x
        if r.fun < best_f:
            best, best_f = x.reshape(n, 3), float(r.fun)
    return best - best.mean(axis=0)
