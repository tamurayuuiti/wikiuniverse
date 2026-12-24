# tests/test_force.py - 力学レイアウトの計算(wu/layout/force.py)
#
# 責務:
# - 反発の計算を、倍精度の総当たりと突き合わせる(全対 / 組分けの近似)。
# - 1 反復の結果を、力の式どおりの素朴な計算と突き合わせる。
# - 決定性と、記事 2 件・辺なし・非連結・重なった点で壊れないことを確かめる。
"""python tests/test_force.py"""

import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from wu.layout import force  # noqa: E402


def repulsion(X, extra):
    X = np.asarray(X, np.float64)
    F = np.zeros_like(X)
    for i in range(len(X)):
        d = X[i] - X
        r2 = np.maximum((d ** 2).sum(1), force.TINY)
        w = 1 / r2 - extra * np.sqrt(r2)
        w[i] = 0
        F[i] = w @ d
    return F


def rel_err(a, b):
    return np.sqrt(((a - b) ** 2).sum() / (b ** 2).sum())


def main():
    rng = np.random.default_rng(0)
    # ---- 反発: 全対は丸め誤差、組分けは数 % に収まる
    blobs = rng.normal(size=(12, 3))[rng.integers(0, 12, 3000)] * 20
    X = (blobs + rng.normal(size=(3000, 3)) * 2).astype(np.float32)
    for extra in (0.0, np.float32(3000 ** -1.5)):
        ref = repulsion(X, extra)
        e_all = rel_err(force._push_all(X, extra), ref)
        e_tree = rel_err(force._Tree(X).push(X, extra), ref)
        print(f"extra={extra:.2e}: 全対の誤差 {e_all:.1e}, 組分けの誤差 {e_tree:.1e}")
        assert e_all < 1e-3 and e_tree < 0.05

    # ---- 組分け: すべての点がちょうど 1 回ずつ現れる
    t = force._Tree(X)
    assert np.array_equal(np.sort(t.idx[t.real]), np.arange(len(X)))

    # ---- 1 反復 = 反発 + 引力 d·|d|、長さは温度 √n/10 まで
    n = 50
    X = rng.uniform(-1, 1, (n, 3))
    edges = np.array([(i, i + 1) for i in range(n - 1)] + [(0, 30), (5, 40)])
    F = repulsion(X, 0.0)
    for u, v in edges:
        d = X[u] - X[v]
        F[u] -= d * np.linalg.norm(d)
        F[v] += d * np.linalg.norm(d)
    size = np.linalg.norm(F, axis=1)
    want = X + F * np.minimum(1, 0.1 * np.sqrt(n) / size)[:, None]
    got = force.fruchterman_reingold(X, edges, 1, np.random.default_rng(1))
    assert np.allclose(got, want - want.mean(0), atol=2e-3), np.abs(got - want + want.mean(0)).max()

    # ---- 決定性と、端の場合
    runs = [force.fruchterman_reingold(X, edges, 30, np.random.default_rng(1)) for _ in range(2)]
    assert np.array_equal(*runs)
    none = np.zeros((0, 2), np.int32)
    for name, x, e in (("2 件", X[:2], [(0, 1)]), ("辺なし", X, none),
                       ("非連結", X, edges[:20]), ("重なり", np.zeros((n, 3)), edges),
                       ("組分け・辺なし", rng.uniform(-1, 1, (1500, 3)), none)):
        P = force.fruchterman_reingold(x, e, 30, np.random.default_rng(2))
        assert P.shape == np.shape(x) and np.isfinite(P).all(), name
        assert len(np.unique(P, axis=0)) == len(P), f"{name}: 点が重なったまま"
    print("\n*** FORCE LAYOUT TEST PASSED ***")


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    main()
