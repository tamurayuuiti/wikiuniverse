# wu/layout/force.py — 力学レイアウト(Fruchterman–Reingold、3D)の計算
#
# 責務:
# - 辺でつながる記事は引き合い(距離の 2 乗)、すべての記事は反発し合う(距離に反比例)
#   という igraph の layout_fruchterman_reingold(3D)と同じ力の式・同じ温度の下げ方で、
#   座標を反復して決める。
# - igraph の 3D 版は全対の反発を 1 組ずつ計算する(記事数の 2 乗)。ここでは、近くの組だけを
#   正確に計算し、遠くは「小さな組の重心」にまとめる(_Tree)。
#
# 注意:
# - 反発は行列積で求める: 距離² = |a|² + |b|² − 2ab、力 = a·Σw − Σw b(w = 1/距離²)。
#   座標は組の重心からの差で持ち、単精度の桁落ちを避ける。
# - 決定的: 乱数は渡された rng だけを使う。

from __future__ import annotations

import numpy as np
import scipy.sparse as sp
from scipy.sparse.csgraph import connected_components

LEAF = 32          # 1 組の記事数(の上限)
NEAR = 6          # 正確に計算する、近い組の数(自分の組を含む)
REGROUP = 4        # 組を作り直す間隔(反復)
DIRECT = 900       # これ以下の記事数は、全対をそのまま計算する方が速い
BLOCK = 512        # 一度に計算する行数(中間の行列が L2 に収まる大きさ)
TINY = 1e-5        # 距離² の下限(重なった点で力が発散しない)


def _pull(a, b, mass, extra, zero):
    """b(…, s, 3)から a(…, t, 3)への反発。mass は b の重み、zero は対象外の組の (添字)。"""
    w = np.matmul(a, np.swapaxes(b, -1, -2))
    w *= -2
    w += np.einsum("...ij,...ij->...i", a, a)[..., None]
    w += np.einsum("...ij,...ij->...i", b, b)[..., None, :]
    np.maximum(w, TINY, out=w)
    if extra:                    # つながっていないグラフ: 離れすぎを防ぐ項(igraph と同じ)
        w = 1 / w - extra * np.sqrt(w)
    else:
        np.reciprocal(w, out=w)
    if mass is not None:
        w *= mass
    w[zero] = 0
    f = np.matmul(w, b)
    np.subtract(a * w.sum(-1, keepdims=True), f, out=f)
    return f


def _groups(P: np.ndarray, leaves: int) -> np.ndarray:
    """点を、最も広い軸の中央値で 2 等分し続けて leaves 組に分ける。(組, 点の番号)"""
    idx = np.arange(len(P)).reshape(1, -1)
    while len(idx) < leaves:
        Q = P[idx]
        axis = np.ptp(Q, axis=1).argmax(1)
        key = np.take_along_axis(Q, axis[:, None, None], 2)[..., 0]
        half = idx.shape[1] // 2
        idx = np.take_along_axis(idx, np.argpartition(key, half, axis=1), 1).reshape(-1, half)
    return idx


class _Tree:
    """点の組分けと、組ごとの近い組。数反復のあいだ使い回す。"""

    def __init__(self, X: np.ndarray):
        n = len(X)
        leaves = 1 << int(np.ceil(np.log2(n / LEAF)))
        size = -(-n // leaves)
        self.n, self.leaves, self.size = n, leaves, size
        self.pad = np.arange(leaves * size) % n     # 端数は、重さ 0 の写しで埋める
        idx = _groups(X[self.pad], leaves)
        self.mass = (idx < n).astype(X.dtype)
        self.idx = self.pad[idx]
        self.real = idx < n
        self.total = self.mass.sum(1)
        _, c = self.place(X)
        d = ((c[:, None] - c[None]) ** 2).sum(-1)
        d[np.arange(leaves), np.arange(leaves)] = -1
        self.near = np.argpartition(d, NEAR - 1, axis=1)[:, :NEAR] if leaves > NEAR \
            else np.tile(np.arange(leaves), (leaves, 1))

    def place(self, X):
        P = X[self.idx]
        c = np.einsum("ijk,ij->ik", P, self.mass) / self.total[:, None]
        return P, c

    def push(self, X, extra):
        """全点の反発。遠い組は重心 1 点に、近い組は 1 点ずつ。"""
        P, c = self.place(X)
        F = np.empty_like(X)
        step = max(1, BLOCK // self.size)
        for i in range(0, self.leaves, step):
            near = self.near[i:i + step]
            b = len(near)
            row = np.arange(b)[:, None]
            f = _pull(P[i:i + step], np.broadcast_to(c, (b, *c.shape)), self.total, extra,
                      (row, slice(None), near))
            o = c[i:i + step, None]
            src = P[near].reshape(b, -1, 3) - o
            own = self.idx[near].reshape(b, 1, -1) == self.idx[i:i + step][..., None]
            f += _pull(P[i:i + step] - o, src, self.mass[near].reshape(b, 1, -1), extra, own)
            real = self.real[i:i + step]
            F[self.idx[i:i + step][real]] = f[real]
        return F


def _push_all(X, extra):
    n = len(X)
    F = np.empty_like(X)
    for i in range(0, n, BLOCK):
        a = X[i:i + BLOCK]
        r = np.arange(len(a))
        F[i:i + BLOCK] = _pull(a, X, None, extra, (r, i + r))
    return F


def fruchterman_reingold(X: np.ndarray, edges: np.ndarray, niter: int,
                         rng: np.random.Generator) -> np.ndarray:
    """初期座標 X(n, 3)から niter 回の反復で求めた座標。"""
    n = len(X)
    X = np.array(X, np.float32)
    edges = np.asarray(edges).reshape(-1, 2)
    u, v = edges[:, 0].astype(np.intp), edges[:, 1].astype(np.intp)
    m = len(u)
    # 辺ごとの力を端点へ配る行列(u には −、v には +)
    give = sp.csr_matrix((np.repeat(np.float32([-1, 1]), m),
                          (np.concatenate([u, v]), np.tile(np.arange(m), 2))), shape=(n, m))
    linked = connected_components(
        sp.coo_matrix((np.ones(m, np.int8), (u, v)), shape=(n, n)), directed=False)[0] == 1
    extra = 0.0 if linked else np.float32(n ** -1.5)
    X += rng.normal(scale=1e-6, size=X.shape).astype(np.float32)
    temp = 0.1 * np.sqrt(n)
    tree = None
    for t in range(niter):
        if n <= DIRECT:
            F = _push_all(X, extra)
        else:
            if t % REGROUP == 0:
                tree = _Tree(X)
            F = tree.push(X, extra)
        d = X.take(u, axis=0)
        d -= X.take(v, axis=0)
        d *= np.sqrt(np.einsum("ij,ij->i", d, d))[:, None]
        F += give @ d
        limit = temp * (1 - t / niter)
        size = np.sqrt(np.einsum("ij,ij->i", F, F))
        F *= np.minimum(1, limit / np.maximum(size, 1e-12))[:, None].astype(np.float32)
        X += F
        X -= X.mean(axis=0)
    return X.astype(np.float64)
