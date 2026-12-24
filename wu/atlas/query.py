# wu/atlas/query.py — アトラスへの問い合わせ(検索・記事・関連・航路)
#
# 責務:
# - data/atlas/index/ を mmap で開き、読み取り専用の問い合わせに答える。
#   HTTP には依存しない(テストとサーバの両方がここを呼ぶ)。
#
# 注意:
# - 記事はすべて星番号(star id)で受け渡しする(build.py の契約)。
# - 関連度 = 共通のリンク先・リンク元を希少さで重みづけた和(Adamic-Adar)を
#   相手の規模で割り、相互リンクを優遇したもの。年や一覧など「交差点」の
#   記事は、誰とでも縁があるので関連・航路から外す。
# - 航路の基本は幅優先の最短経路。同じ長さの経路が複数あれば、有名すぎる
#   記事を避けた道を選ぶ(その方が道のりに意味が出る)。交差点を避けると道が無い
#   ときに限り、交差点も通る。

from __future__ import annotations

import json
import re
from pathlib import Path

import numpy as np

from ..sqlparse import h64
from . import naming

RELATED = 14
# これより多く参照される記事は、共通点としての情報がほとんど無い。
SHARED_CAP = 20_000
# 関連記事の計算で使う共通点の数の上限(希少なものから)。
SHARED_MAX = 3000
# 航路の選択肢: 最短と重ならない別の道の数。
ALTERNATIVES = 2
# 静かな道で通らない記事の被リンク数(道が無ければ順に緩める)。
QUIET_CAPS = (150, 600, 5000)
# 話題をつたう道の探索幅と、両端それぞれからの深さ。
BEAM = 4000
NEAR_DEPTH = 3
# 各駅で見せる、ほかの行き先の数。
STOP_LINKS = 60


def _gather(ptr, idx, nodes):
    """nodes の全隣接を連結して (相手, 元ノードの添字) を返す。"""
    s = ptr[nodes]
    c = ptr[nodes + 1] - s
    total = int(c.sum())
    if total == 0:
        return np.zeros(0, np.int64), np.zeros(0, np.int64)
    own = np.repeat(np.arange(len(nodes)), c)
    at = np.arange(total) - np.repeat(np.cumsum(c) - c, c) + np.repeat(s, c)
    return np.asarray(idx[at], np.int64), own


def _cheapest(v, own, c, best):
    """行き先 v ごとに、費用 c が最小の候補を 1 つ残す(v の小さい順。同額なら先のもの)。

    best は全記事ぶんの作業領域。無限大で渡し、無限大に戻して返す。候補全体は並べ替えない。
    """
    np.minimum.at(best, v, c)
    m = c == best[v]
    v, own, c = v[m], own[m], c[m]
    best[v] = np.inf
    v, at = np.unique(v, return_index=True)
    return v, own[at], c[at]


class Atlas:
    def __init__(self, root):
        d = Path(root) / "index"
        if not (d / "out_ptr.npy").exists():
            raise FileNotFoundError(
                f"{d} がありません(python -m wu run publish で生成)")

        def big(name):
            return np.load(d / f"{name}.npy", mmap_mode="r")
        self.out_ptr, self.in_ptr = np.load(d / "out_ptr.npy"), np.load(d / "in_ptr.npy")
        self.out_idx, self.in_idx = big("out_idx"), big("in_idx")
        self.galaxy = np.load(d / "galaxy.npy")
        self.cross = np.load(d / "crossroad.npy")
        self.pickable = np.load(d / "pickable.npy")
        self.alias_hash, self.alias_star = big("alias_hash"), big("alias_star")
        self.t_off, self.n_off = np.load(d / "titles_off.npy"), np.load(d / "norm_off.npy")
        self.t_buf = np.memmap(d / "titles.txt", np.uint8, "r")
        self.norm = b"\n" + (d / "norm.txt").read_bytes()
        with open(Path(root) / "universe.json", encoding="utf-8") as f:
            self.macro = np.array([g["macro"] for g in json.load(f)["galaxies"]])
        self.n = len(self.galaxy)
        self.indeg = np.diff(self.in_ptr)
        self.outdeg = np.diff(self.out_ptr)
        self.fame = np.log2(4.0 + self.indeg)      # 航路の費用: 有名な記事ほど高い
        self.heft = np.sqrt(self.outdeg + 2.0 * np.sqrt(self.indeg) + 25.0)
        self.g_start = np.searchsorted(
            self.galaxy, np.arange(int(self.galaxy.max()) + 2))

    # ---- 基本
    def raw_title(self, i: int) -> str:
        return bytes(self.t_buf[self.t_off[i]:self.t_off[i + 1] - 1]).decode("utf-8")

    def title(self, i: int) -> str:
        return naming.display(self.raw_title(i))

    def outs(self, i: int) -> np.ndarray:
        return np.asarray(self.out_idx[self.out_ptr[i]:self.out_ptr[i + 1]], np.int64)

    def ins(self, i: int) -> np.ndarray:
        return np.asarray(self.in_idx[self.in_ptr[i]:self.in_ptr[i + 1]], np.int64)

    def brief(self, i: int) -> dict:
        i = int(i)
        return {"id": i, "title": self.title(i), "galaxy": int(self.galaxy[i])}

    def check(self, i) -> int:
        i = int(i)
        if not 0 <= i < self.n:
            raise KeyError(f"記事 {i} は存在しません")
        return i

    def titles(self, g: int) -> list[str]:
        """銀河の全記事タイトル(星番号順 = 有名な順)。"""
        if not 0 <= g < len(self.g_start) - 1:
            raise KeyError(f"銀河 {g} は存在しません")
        s, e = int(self.g_start[g]), int(self.g_start[g + 1])
        if e == s:
            return []
        raw = bytes(self.t_buf[self.t_off[s]:self.t_off[e] - 1]).decode("utf-8")
        return [naming.display(t) for t in raw.split("\n")]

    # ---- 検索
    def alias(self, q: str) -> int | None:
        """タイトルまたはリダイレクトとの完全一致。"""
        t = re.sub(r"[ _]+", "_", q.strip())
        for v in dict.fromkeys((t, t[:1].upper() + t[1:], t.upper())):
            h = np.uint64(h64(v.encode("utf-8")))
            j = int(np.searchsorted(self.alias_hash, h))
            if j < len(self.alias_hash) and self.alias_hash[j] == h:
                return int(self.alias_star[j])
        return None

    def search(self, q: str, limit: int = 12) -> list[dict]:
        key = naming.normalize(q)[:80].encode("utf-8")
        if not key:
            return []
        # 1 文字の部分一致は候補が多すぎて役に立たないため、前方一致に絞る。
        pat = re.escape(key) if len(naming.normalize(q)) > 1 else b"\n" + re.escape(key)
        at = np.fromiter((m.start() for m in re.finditer(pat, self.norm)), np.int64)
        if len(at) and pat.startswith(b"\n"):
            at += 1
        hit = np.unique(np.searchsorted(self.n_off, at - 1, side="right") - 1)
        hit = hit[(hit >= 0) & (hit < self.n)]
        out, seen = [], set()
        exact = self.alias(q)
        if exact is not None:
            b = self.brief(exact)
            if naming.normalize(b["title"]) != key.decode("utf-8"):
                b["via"] = q.strip()
            out.append(b)
            seen.add(exact)
        if len(hit):
            size = (self.n_off[hit + 1] - self.n_off[hit] - 1).astype(np.float64)
            starts = np.isin(self.n_off[hit] + 1, at)
            score = (np.log10(1.0 + self.indeg[hit]) + 2.0 * starts
                     + 6.0 * (starts & (size == len(key)))
                     - 1.2 * np.log10(size / len(key)))
            for i in hit[np.argsort(-score, kind="stable")[:limit + 1]]:
                if int(i) not in seen:
                    out.append(self.brief(i))
        return out[:limit]

    # ---- 関連記事
    def _shared(self, i: int):
        """(相手, 共通点, 重み) — 同じ記事へ言及 / 同じ記事から言及。"""
        parts = []
        for ptr, idx, back, bidx, deg in (
                (self.out_ptr, self.out_idx, self.in_ptr, self.in_idx, self.indeg),
                (self.in_ptr, self.in_idx, self.out_ptr, self.out_idx, self.outdeg)):
            m = np.asarray(idx[ptr[i]:ptr[i + 1]], np.int64)
            m = m[(deg[m] <= SHARED_CAP) & ~self.cross[m]]
            if len(m) > SHARED_MAX:   # 巨大記事: 希少な共通点から優先して使う
                m = m[np.argsort(deg[m], kind="stable")[:SHARED_MAX]]
            v, own = _gather(back, bidx, m)
            parts.append((v, m[own], 1.0 / np.log(2.0 + deg[m[own]])))
        # 「どこから言及されるか」は雑音が多い。本文が短く、言及先だけでは
        # 判断できない記事ほど頼る。
        trust = 25.0 / (25.0 + self.outdeg[i])
        parts[1] = (parts[1][0], parts[1][1], parts[1][2] * trust)
        return [np.concatenate(x) for x in zip(*parts)]

    def related(self, i: int, k: int = RELATED) -> list[dict]:
        v, via, w = self._shared(i)
        out, inn = self.outs(i), self.ins(i)
        score = np.bincount(v, w, minlength=self.n) if len(v) else np.zeros(self.n)
        score[out] += 0.6
        score[inn] += 0.4
        mutual = np.intersect1d(out, inn)
        score /= self.heft
        score[mutual] *= 2.0
        score[self.cross] = 0
        score[i] = 0
        k = min(k, self.n - 1)
        top = np.argpartition(-score, k - 1)[:k] if k > 0 else np.zeros(0, int)
        top = top[np.argsort(-score[top], kind="stable")]
        top = top[score[top] > 0]
        best = float(score[top[0]]) if len(top) else 1.0
        both, o, c = set(mutual.tolist()), set(out.tolist()), set(inn.tolist())
        res = []
        for j in top.tolist():
            m = v == j
            # 理由として見せるのは、珍しいだけでなく多少は知られた共通点。
            known = np.minimum(1.0, self.indeg[via[m]] / 40.0)
            s = via[m][np.argsort(-w[m] * known, kind="stable")]
            s = [x for x in dict.fromkeys(s.tolist()) if x not in (i, j)][:3]
            res.append({**self.brief(j), "score": round(float(score[j]) / best, 3),
                        "link": "both" if j in both else "out" if j in o
                        else "in" if j in c else "none",
                        "shared": [self.title(x) for x in s]})
        return res

    def article(self, i: int, links: int = 150) -> dict:
        i = self.check(i)
        rel = self.related(i)
        ids = [r["id"] for r in rel]
        pos = {x: k for k, x in enumerate(ids)}
        web = sorted({tuple(sorted((k, pos[y])))
                      for k, x in enumerate(ids)
                      for y in np.intersect1d(self.outs(x), ids).tolist()
                      if y != x})
        out, inn = self.outs(i), self.ins(i)
        # 実際のリンク先: 名の知れたものを上から(多すぎると線で埋まるため)。
        show = out[np.argsort(-self.indeg[out], kind="stable")]
        show = show[~self.cross[show]][:links]
        return {**self.brief(i), "out": int(len(out)), "in": int(len(inn)),
                "mutual": int(len(np.intersect1d(out, inn))),
                "related": rel, "web": web, "links": show.tolist()}

    # ---- 航路
    def _grow(self, ptr, idx, front, cost, dist, level, ok, back, best):
        """1 段広げる。各新ノードへ、最も安い親を選んで記録する。"""
        v, own = _gather(ptr, idx, front)
        u = front[own]
        m = (dist[v] < 0) & ok[v]
        v, u = v[m], u[m]
        if len(v) == 0:
            return v
        v, u, c = _cheapest(v, u, cost[u] + self.fame[v], best)
        dist[v], cost[v], back[v] = level, c, u
        return v

    def routes(self, a: int, b: int) -> list[dict]:
        """a から b へ、本文リンクだけをたどる道の選択肢(先頭が最短)。

        short 最短 / alt* 最短と途中の記事が重ならない別の道 /
        near 話題の飛び移りが少ない道 / quiet 有名な記事を通らない道。
        """
        a, b = self.check(a), self.check(b)
        if a == b:
            raise ValueError("出発地と目的地が同じです")
        ok = ~self.cross
        first = self._route(a, b, ok)
        if first is None:   # 交差点を避けると道が無い
            ok = np.ones(self.n, bool)
            first = self._route(a, b, ok)
            if first is None:
                return []
        found = [("short", first)]
        rest = ok.copy()
        for k in range(ALTERNATIVES):
            rest[found[-1][1][1:-1]] = False
            path = self._route(a, b, rest, direct=False)
            if path is None or len(path) > len(first) + 1:
                break
            found.append((f"alt{k + 1}", path))
        found.append(("near", self._near(a, b, ok)))
        for cap in QUIET_CAPS:
            path = self._route(a, b, ok & (self.indeg <= cap), direct=False)
            if path:
                found.append(("quiet", path))
                break
        out, seen = [], set()
        for key, path in found:
            if path and tuple(path) not in seen:
                seen.add(tuple(path))
                out.append({"key": key, "stops": self._stops(path)})
        return out

    def _stops(self, path) -> list[dict]:
        stops = []
        for k, i in enumerate(path):
            out = self.outs(i)
            show = out[~self.cross[out]]
            show = show[np.argsort(-self.indeg[show], kind="stable")][:STOP_LINKS]
            s = {**self.brief(i), "out": int(len(out)), "links": show.tolist()}
            if k:
                s["mutual"] = bool(np.isin(path[k - 1], out))
            stops.append(s)
        return stops

    def _step(self, u, v):
        """記事 u → v の「話題の飛び」の大きさ。"""
        gu, gv = self.galaxy[u], self.galaxy[v]
        jump = np.where(gu == gv, 0.0, np.where(self.macro[gu] == self.macro[gv], 1.5, 4.0))
        return 2.0 + jump + 0.35 * self.fame[v]

    def _near(self, a, b, ok) -> list[int] | None:
        """話題の飛びの合計が小さい道。両端から、安い順に BEAM 件ずつ広げる。"""
        best = np.full(self.n, np.inf)

        def spread(ptr, idx, start, forward):
            levels = [(np.array([start]), np.zeros(1), np.array([-1]))]
            for _ in range(NEAR_DEPTH):
                node, cost, _p = levels[-1]
                v, own = _gather(ptr, idx, node)
                m = ok[v] | (v == a) | (v == b)
                v, own = v[m], own[m]
                if len(v) == 0:
                    break
                c = cost[own] + (self._step(node[own], v) if forward
                                 else self._step(v, node[own]))
                v, own, c = _cheapest(v, own, c, best)
                if len(v) > BEAM:
                    keep = np.sort(np.argsort(c, kind="stable")[:BEAM])
                    v, own, c = v[keep], own[keep], c[keep]
                levels.append((v, c, own))
            return levels

        def trace(levels, depth, at):
            path = []
            while depth >= 0:
                path.append(int(levels[depth][0][at]))
                at = int(levels[depth][2][at])
                depth -= 1
            return path
        f = spread(self.out_ptr, self.out_idx, a, True)
        r = spread(self.in_ptr, self.in_idx, b, False)
        meets = []
        for i, (fv, fc, _x) in enumerate(f):
            for j, (rv, rc, _y) in enumerate(r):
                _v, x, y = np.intersect1d(fv, rv, assume_unique=True, return_indices=True)
                if i + j < 2 or len(x) == 0:
                    continue
                k = int(np.argmin(fc[x] + rc[y]))
                meets.append((float(fc[x[k]] + rc[y[k]]), i, j, int(x[k]), int(y[k])))
        for _c, i, j, x, y in sorted(meets):
            path = trace(f, i, x)[::-1] + trace(r, j, y)[1:]
            if len(set(path)) == len(path):
                return path
        return None

    def _route(self, a, b, ok, direct=True):
        """幅優先の最短路。direct=False なら a → b の直接のリンクは使わない。"""
        ok = ok.copy()
        ok[[a, b]] = True
        df, db = np.full(self.n, -1, np.int8), np.full(self.n, -1, np.int8)
        cf, cb = np.zeros(self.n), np.zeros(self.n)
        pf, pb = np.full(self.n, -1, np.int64), np.full(self.n, -1, np.int64)
        best = np.full(self.n, np.inf)
        df[a] = db[b] = 0
        ff, fb = np.array([a]), np.array([b])
        lf = lb = 0
        while len(ff) and len(fb) and lf + lb < 40:
            wf = int((self.out_ptr[ff + 1] - self.out_ptr[ff]).sum())
            wb = int((self.in_ptr[fb + 1] - self.in_ptr[fb]).sum())
            if wf <= wb:
                lf += 1
                ff = self._grow(self.out_ptr, self.out_idx, ff, cf, df, lf, ok, pf, best)
                new = ff
            else:
                lb += 1
                fb = self._grow(self.in_ptr, self.in_idx, fb, cb, db, lb, ok, pb, best)
                new = fb
            if not direct:
                if lf == 1:
                    df[b] = -1
                if lb == 1:
                    db[a] = -1
            meet = new[(df[new] >= 0) & (db[new] >= 0)]
            if len(meet):
                # 出会った節の費用は両側で数えているので 1 回分を引く。
                c = cf[meet] + cb[meet] - self.fame[meet]
                m = int(meet[np.lexsort((meet, c))[0]])
                head, tail = [m], []
                while pf[head[-1]] >= 0:
                    head.append(int(pf[head[-1]]))
                x = m
                while pb[x] >= 0:
                    x = int(pb[x])
                    tail.append(x)
                return head[::-1] + tail
        return None

    # ---- 出会い
    def picks(self, k: int = 6, seed: int | None = None,
              known: bool = False) -> list[dict]:
        """行き先の候補: ほどほどに知られた記事を、銀河が偏らないように選ぶ。

        known = 誰でも知っていそうな記事に絞る(航路の両端に使う)。
        """
        lo, hi = (900, 12_000) if known else (60, 4000)
        rng = np.random.default_rng(seed)
        ok = np.flatnonzero((self.indeg >= lo) & (self.indeg <= hi)
                            & (self.outdeg >= 25) & ~self.cross & self.pickable)
        if len(ok) == 0:
            ok = np.arange(self.n)
        g = self.galaxy[ok]
        p = 1.0 / np.sqrt(np.bincount(g)[g])
        k = min(k, len(ok))
        return [self.brief(i) for i in rng.choice(ok, k, replace=False, p=p / p.sum())]
