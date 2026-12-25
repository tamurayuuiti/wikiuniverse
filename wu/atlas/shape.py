# wu/atlas/shape.py — 銀河の形づくり
#
# 責務:
# - 銀河内の記事座標(力学レイアウトの塊)を、実在の銀河らしい分布へ写す。
#   絵(テクスチャ)を貼らず、星=記事そのものの並びで渦巻や楕円を表す。
#
# 注意:
# - 写像は「半径の順位変換 → 円盤への射影 → 角度の連続な歪み → 半径に応じた
#   ひねり」で、いずれも連続。元の配置で隣り合う記事は写した後も近くに残る
#   (近傍の保持率は build が meta.quality に記録する)。
# - 形そのもの(腕の本数・傾き)は装飾で、意味を持たない。意味を持つのは
#   「近い星どうしは関係が深い」ことと、銀河・銀河団の位置関係である。
# - 決定的: 乱数は使わず、銀河 id のハッシュから変奏を決める。
# - 出力は単位球内(|p| <= 1)に収まる = レイアウトの包含保証を壊さない。

from __future__ import annotations

import numpy as np

# これ未満の銀河は腕を作れるほど星がないため、不規則銀河(塊のまま)にする。
SPIRAL_MIN = 300


def _hash01(gid: int, salt: int) -> float:
    x = np.sin((gid + 1) * 12.9898 + salt * 78.233) * 43758.5453
    return float(x - np.floor(x))


def _frame(P: np.ndarray, gid: int) -> np.ndarray:
    """円盤の基底(行 = e1, e2, 法線)。最も薄い主軸を法線にして潰れを抑える。"""
    _, vec = np.linalg.eigh(np.cov(P.T))
    nrm = vec[:, 0]
    if nrm[2] < 0:
        nrm = -nrm
    # 真横を向いた円盤ばかりになると腕が見えないため、宇宙の円盤面へ寄せる。
    phi = 2 * np.pi * _hash01(gid, 3)
    tilt = 0.75 * _hash01(gid, 4)
    lean = np.array([np.cos(phi) * tilt, np.sin(phi) * tilt, 1.0])
    nrm = 0.45 * nrm + lean
    nrm /= np.linalg.norm(nrm)
    e1 = vec[:, 2] - nrm * float(vec[:, 2] @ nrm)
    if np.linalg.norm(e1) < 1e-6:
        e1 = np.cross(nrm, [1.0, 0.0, 0.0])
    e1 /= np.linalg.norm(e1)
    return np.stack([e1, np.cross(nrm, e1), nrm])


def swirl(gid: int) -> tuple[int, float]:
    """渦巻の (腕の本数, 巻きの強さと向き)。"""
    wind = (2.3 + 1.3 * _hash01(gid, 2)) * (1 if _hash01(gid, 5) < 0.5 else -1)
    return (2 if _hash01(gid, 1) < 0.72 else 3), wind


def grip(rd: np.ndarray) -> np.ndarray:
    """角度を腕の稜線へ寄せる強さ(1 未満なので、寄せても並び順は変わらない)。"""
    return 0.80 * np.clip((rd - 0.08) / 0.25, 0.0, 1.0)


def thickness(rd: np.ndarray) -> np.ndarray:
    """円盤の厚み: 中心は膨らみ(バルジ)、外は薄い。"""
    return 0.035 + 0.20 * np.exp(-((rd / 0.17) ** 2))


def _quantile(v: np.ndarray) -> np.ndarray:
    q = np.empty(len(v))
    q[np.argsort(v, kind="stable")] = (np.arange(len(v)) + 0.5) / len(v)
    return q


def shape(P: np.ndarray, gid: int, diffuse: bool = False) -> np.ndarray:
    """中心原点・半径 1 に正規化した記事座標を、銀河の形へ写す。"""
    n = len(P)
    if n < 3:
        return P * 0.5
    P = P - np.median(P, axis=0)
    r = np.linalg.norm(P, axis=1)
    if r.max() < 1e-9:
        return np.zeros_like(P)
    U = P / np.maximum(r, 1e-9)[:, None]
    if n < SPIRAL_MIN or diffuse:
        # 不規則銀河・楕円銀河: 塊のまま、中心への詰まりだけを解く。
        out = U * (0.97 * _quantile(r) ** 0.55)[:, None]
        if diffuse and n >= SPIRAL_MIN:
            B = _frame(P, gid)
            out = (out @ B.T * np.array([1.0, 0.8, 0.5])) @ B
        return out

    B = _frame(P, gid)
    L = P @ B.T
    rho = np.hypot(L[:, 0], L[:, 1])
    # 中心ほど濃く、外へなだらかに薄れる円盤(面密度は指数円盤に近い)。
    rd = 0.03 + 0.92 * _quantile(rho) ** 0.72
    th = np.arctan2(L[:, 1], L[:, 0])
    arms, wind = swirl(gid)
    th = th - grip(rd) / arms * np.sin(arms * th)
    th = th + wind * np.log(rd + 0.12)
    h = (2 * _quantile(L[:, 2]) - 1)
    Q = np.stack([rd * np.cos(th), rd * np.sin(th), h * thickness(rd)], axis=1)
    m = np.linalg.norm(Q, axis=1)
    Q /= np.maximum(m, 1.0)[:, None]
    return Q @ B


def neighbour_recall(A: np.ndarray, B: np.ndarray, k: int = 10,
                     sample: int = 200) -> float:
    """写像の前後で、近傍 k 件がどれだけ保たれたか(標本平均)。"""
    n = len(A)
    if n <= k + 1:
        return 1.0
    idx = np.unique(np.linspace(0, n - 1, min(sample, n)).astype(int))
    hit = 0.0
    for i in idx:
        a = np.argpartition(((A - A[i]) ** 2).sum(axis=1), k + 1)[:k + 1]
        b = np.argpartition(((B - B[i]) ** 2).sum(axis=1), k + 1)[:k + 1]
        hit += (len(np.intersect1d(a, b)) - 1) / k
    return hit / len(idx)
