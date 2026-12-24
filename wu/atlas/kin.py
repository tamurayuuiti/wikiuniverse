# wu/atlas/kin.py — 全記事の関連記事をまとめて求める(静的サイトの書き出し用)
#
# 責務:
# - 記事ごとに、関連の深い RELATED 件・点数・つながり・理由(共通点)・関連記事どうしの
#   リンクを求める。式と選び方は query.Atlas.related / article と同じ。
#
# 注意:
# - 1 件ずつ解く query と違い、全記事(約 150 万)を 1 分ほどで解くために numba で書く。
#   式を変えるときは両方を直す(tests/test_site.py が 1 件ずつ突き合わせる)。
# - 同点の記事は番号の小さい方を、同点の共通点は先に数える方(共通のリンク先が先)を採る。

from __future__ import annotations

import numpy as np
from numba import get_thread_id, njit, prange

from .query import RELATED, SHARED_CAP, SHARED_MAX

WHY = 3               # 理由として見せる共通点の数
WEB = RELATED * (RELATED - 1) // 2
OUT, IN = 1, 2        # つながりの印(両方なら相互リンク)
TILE = 1 << 17        # 1 度に数える相手の範囲(作業場所 1 MB が、CPU の 2 次キャッシュに収まる)


@njit(cache=True)
def _common(m, deg, cross):
    """共通点として使う記事(昇順)。多すぎるときは希少なものだけ。"""
    m = m[(deg[m] <= SHARED_CAP) & ~cross[m]]
    if len(m) > SHARED_MAX:
        o = np.argsort(deg[m], kind="mergesort")[:SHARED_MAX]
        m = np.sort(m[o])
    return m


@njit(cache=True)
def _has(row, v):
    k = np.searchsorted(row, v)
    return k < len(row) and row[k] == v


@njit(cache=True)
def _insert(js, ps, c, j, p):
    """点数の高い順(同点は番号順)の並びに (j, p) を入れ、件数を返す。"""
    if c == RELATED:
        if p < ps[c - 1] or (p == ps[c - 1] and j > js[c - 1]):
            return c
        c -= 1
    k = c
    while k > 0 and (ps[k - 1] < p or (ps[k - 1] == p and js[k - 1] > j)):
        ps[k], js[k] = ps[k - 1], js[k - 1]
        k -= 1
    ps[k], js[k] = p, j
    return c + 1


@njit(cache=True)
def _add(a, h, n, row, low, w):
    """row の全員に w を足し、初めて現れた相手を h に控える。控えた数を返す。"""
    for j in row:
        k = j - low
        if a[k] == 0.0:
            h[n] = k
            n += 1
        a[k] += w
    return n


@njit(parallel=True, cache=True)
def _cuts(ptr, idx, tiles):
    """行ごとに、各区画(記事の番号 TILE 個ずつ)の始まる位置(最後は行の終わり)。"""
    at = np.zeros((len(ptr) - 1, tiles + 1), ptr.dtype)
    for v in prange(len(at)):
        row = at[v]
        for x in range(ptr[v], ptr[v + 1]):
            row[idx[x] // TILE + 1] += 1
        row[0] = ptr[v]
        for t in range(tiles):
            row[t + 1] += row[t]
    return at


@njit(parallel=True, cache=True)
def solve(s, e, op, oi, ip, ii, ot, it, cross, norm, acc, hit, wout, win):
    """記事 s..e-1 の (件数, 番号, 点数, つながり, 理由, 関連記事どうしのリンク, 相互リンクの数)。

    1 件につき平均 8 万回足す。足し先を全記事ぶん持つと CPU のキャッシュから溢れて待ちが
    大半になるので、相手の番号を TILE 個ずつの区画に分け、区画ごとに足して選ぶ
    (ot・it は、リンク先・リンク元の行の中で各区画が始まる位置)。
    acc・hit・wout・win は、スレッドごとの作業場所(すべて 0 で渡し、0 に戻して返す)。
    """
    m = e - s
    num = np.zeros(m, np.int64)
    ids = np.zeros((m, RELATED), np.int32)
    score = np.zeros((m, RELATED))
    link = np.zeros((m, RELATED), np.uint8)
    why = np.full((m, RELATED, WHY), -1, np.int32)
    web = np.zeros((m, WEB), np.uint8)
    mutual = np.zeros(m, np.int64)
    indeg, outdeg = np.diff(ip), np.diff(op)
    for r in prange(m):
        i, t = s + r, get_thread_id()
        a, h, wo, wi = acc[t], hit[t], wout[t], win[t]
        out, inn = oi[op[i]:op[i + 1]], ii[ip[i]:ip[i + 1]]
        co, ci = _common(out, indeg, cross), _common(inn, outdeg, cross)
        trust = 25.0 / (25.0 + len(out))
        for v in co:
            wo[v] = 1.0 / np.log(2.0 + indeg[v])
        for v in ci:
            wi[v] = trust / np.log(2.0 + outdeg[v])
        c = 0
        js, ps = ids[r], score[r]
        for b in range(ot.shape[1] - 1):
            low = b * TILE
            n = _add(a, h, 0, oi[ot[i, b]:ot[i, b + 1]], low, 0.6)
            n = _add(a, h, n, ii[it[i, b]:it[i, b + 1]], low, 0.4)
            for v in co:
                n = _add(a, h, n, ii[it[v, b]:it[v, b + 1]], low, wo[v])
            for v in ci:
                n = _add(a, h, n, oi[ot[v, b]:ot[v, b + 1]], low, wi[v])
            for q in range(n):
                j = low + h[q]
                p, a[h[q]] = a[h[q]], 0.0
                # 相互リンクなら 2 倍になる。それでも届かない相手は、割り算をせずに外す。
                if c == RELATED and 2 * p < ps[c - 1] * norm[j] * (1 - 1e-9):
                    continue
                if j == i or cross[j]:
                    continue
                p /= norm[j]
                if _has(out, j) and _has(inn, j):
                    p *= 2
                c = _insert(js, ps, c, j, p)
        x = y = 0
        while x < len(out) and y < len(inn):
            mutual[r] += out[x] == inn[y]
            x, y = x + (out[x] <= inn[y]), y + (inn[y] <= out[x])
        num[r] = c
        for k in range(c):
            j = js[k]
            link[r, k] = OUT * _has(out, j) + IN * _has(inn, j)
            # 理由: 珍しいだけでなく、多少は知られた共通点を上から。
            best = np.full(WHY, -1.0)
            mine = why[r, k]
            for row, ours, weigh in ((oi[op[j]:op[j + 1]], co, wo), (ii[ip[j]:ip[j + 1]], ci, wi)):
                # 短い方をたどり、もう一方にあるかを調べる(どちらも番号の昇順)。
                short = len(ours) * 8 < len(row)
                for v in (ours if short else row):
                    if weigh[v] == 0.0 or v == i or v == j or (short and not _has(row, v)):
                        continue
                    p, at = weigh[v] * min(1.0, indeg[v] / 40.0), WHY
                    for q in range(WHY):
                        if mine[q] == v:
                            at = q
                    if at < WHY:           # 両方の意味で共通なら、重い方で数える
                        if p <= best[at]:
                            continue
                    elif p > best[WHY - 1]:
                        at = WHY - 1
                    else:
                        continue
                    while at > 0 and best[at - 1] < p:
                        best[at], mine[at] = best[at - 1], mine[at - 1]
                        at -= 1
                    best[at], mine[at] = p, v
        q = 0
        for k in range(c):
            for z in range(k + 1, c):
                j, u = js[k], js[z]
                web[r, q] = _has(oi[op[j]:op[j + 1]], u) or _has(oi[op[u]:op[u + 1]], j)
                q += 1
            q += RELATED - c
        for v in co:
            wo[v] = 0.0
        for v in ci:
            wi[v] = 0.0
    return num, ids, score, link, why, web, mutual


# ---- 書き出しの形(読み手は viewer/src/data/site/library.ts の kin)-----------

ROW_MAX = 4 + RELATED * (3 + 5 * (1 + WHY)) + (WEB + 7) // 8


@njit(cache=True)
def _put(b, n, x):
    """可変長整数を書く。"""
    while x > 127:
        b[n] = (x & 127) | 128
        x >>= 7
        n += 1
    b[n] = x
    return n + 1


@njit(cache=True)
def _name(b, n, v, i, out, seen, m):
    """記事 v を書く(下位 2 ビットが書き方: 0 出てきた順の番号 / 1 リンク先の何番目 / 2 番号の差)。"""
    for k in range(m):
        if seen[k] == v:
            return _put(b, n, k * 4), m
    seen[m] = v
    k = np.searchsorted(out, v)
    if k < len(out) and out[k] == v:
        return _put(b, n, k * 4 + 1), m + 1
    d = np.int64(v) - i
    return _put(b, n, (2 * d if d >= 0 else -2 * d - 1) * 4 + 2), m + 1


@njit(parallel=True, cache=True)
def encode(s, op, oi, num, ids, score, link, why, web, mutual):
    """solve の答え → (記事ごとの行, 行の長さ)。

    行 = 相互リンクの数、件数、関連記事ごとの (点数の下がり幅 × 16 + つながり × 4 + 理由の数、
    記事、理由)、関連記事どうしのリンクの印(組ごとに 1 ビット)。点数は最上位を 1000 とする。
    """
    rows = np.zeros((len(num), ROW_MAX), np.uint8)
    size = np.zeros(len(num), np.int64)
    for r in prange(len(num)):
        i, b, c = s + r, rows[r], num[r]
        out = oi[op[i]:op[i + 1]]
        seen, m = np.zeros(RELATED * (1 + WHY), np.int32), 0
        n = _put(b, _put(b, 0, mutual[r]), c)
        last = 1000
        for k in range(c):
            p = int(np.rint(1000.0 * score[r, k] / score[r, 0]))
            w = 0
            while w < WHY and why[r, k, w] >= 0:
                w += 1
            n = _put(b, n, (last - p) * 16 + link[r, k] * 4 + w)
            last = p
            n, m = _name(b, n, ids[r, k], i, out, seen, m)
            for z in range(w):
                n, m = _name(b, n, why[r, k, z], i, out, seen, m)
        q = at = 0
        for k in range(c):
            for _z in range(k + 1, c):
                b[n + (at >> 3)] |= web[r, q] << (at & 7)
                q += 1
                at += 1
            q += RELATED - c
        size[r] = n + ((at + 7) >> 3)
    return rows, size


class Kin:
    """記事の範囲ごとに、書き出す行を作る係。"""

    def __init__(self, at, jobs: int):
        import numba
        numba.set_num_threads(min(jobs, numba.config.NUMBA_NUM_THREADS))
        numba.set_parallel_chunksize(8)      # 有名な記事が並ぶ所は重いので、細かく配る
        k = numba.get_num_threads()
        self.links = (at.out_ptr, np.array(at.out_idx), at.in_ptr, np.array(at.in_idx))
        tiles = -(-at.n // TILE)
        self.near = (_cuts(*self.links[:2], tiles), _cuts(*self.links[2:], tiles),
                     np.array(at.cross),
                     np.sqrt(at.outdeg + 2.0 * np.sqrt(at.indeg) + 25.0))
        self.room = (np.zeros((k, TILE)), np.zeros((k, TILE), np.int32),
                     np.zeros((k, at.n)), np.zeros((k, at.n)))

    def solve(self, s: int, e: int):
        return solve(s, e, *self.links, *self.near, *self.room)

    def rows(self, s: int, e: int) -> tuple[bytes, np.ndarray]:
        """記事 s..e-1 の行をつなげたものと、各行の長さ。"""
        rows, size = encode(s, *self.links[:2], *self.solve(s, e))
        return rows[np.arange(ROW_MAX) < size[:, None]].tobytes(), size
