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
# - 航路は幅優先の最短経路。同じ長さの経路が複数あれば、有名すぎる記事を
#   避けた道を選ぶ(その方が道のりに意味が出る)。交差点を避けると道が無い
#   ときに限り、交差点も通る。

from __future__ import annotations

import re
from pathlib import Path

import numpy as np

from ..sqlparse import h64
from . import naming

RELATED = 14
# これより多く参照される記事は、共通点としての情報がほとんど無い。
SHARED_CAP = 20_000
# 寄り道の航路で通らない記事の被リンク数。
SCENIC_CAP = 600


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
        self.n = len(self.galaxy)
        self.indeg = np.diff(self.in_ptr)
        self.outdeg = np.diff(self.out_ptr)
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
            if len(m) > 3000:   # 巨大記事: 希少な共通点から優先して使う
                m = m[np.argsort(deg[m], kind="stable")[:3000]]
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
        score /= np.sqrt(self.outdeg + 2.0 * np.sqrt(self.indeg) + 25.0)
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
    def _grow(self, ptr, idx, front, cost, dist, level, ok, back):
        """1 段広げる。各新ノードへ、最も安い親を選んで記録する。"""
        v, own = _gather(ptr, idx, front)
        u = front[own]
        m = (dist[v] < 0) & ok[v]
        v, u = v[m], u[m]
        if len(v) == 0:
            return v
        c = cost[u] + np.log2(4.0 + self.indeg[v])
        o = np.lexsort((u, c, v))
        v, u, c = v[o], u[o], c[o]
        first = np.ones(len(v), bool)
        first[1:] = v[1:] != v[:-1]
        v, u, c = v[first], u[first], c[first]
        dist[v], cost[v], back[v] = level, c, u
        return v

    def route(self, a: int, b: int, scenic: bool = False) -> dict | None:
        """a から b へ、本文リンクだけをたどる最短の道。"""
        a, b = self.check(a), self.check(b)
        if a == b:
            return {"stops": [self.brief(a)], "scenic": scenic}
        for cap in ((SCENIC_CAP, 5000, None) if scenic else (None,)):
            ok = ~self.cross
            if cap:
                ok = ok & (self.indeg <= cap)
            path = self._route(a, b, ok)
            if path is None and not cap:
                path = self._route(a, b, np.ones(self.n, bool))
            if path:
                stops = []
                for k, i in enumerate(path):
                    s = self.brief(i)
                    if k:
                        s["mutual"] = bool(np.isin(path[k - 1], self.outs(i)))
                    stops.append(s)
                return {"stops": stops, "scenic": scenic}
        return None

    def _route(self, a, b, ok):
        ok = ok.copy()
        ok[[a, b]] = True
        df, db = np.full(self.n, -1, np.int8), np.full(self.n, -1, np.int8)
        cf, cb = np.zeros(self.n), np.zeros(self.n)
        pf, pb = np.full(self.n, -1, np.int64), np.full(self.n, -1, np.int64)
        df[a] = db[b] = 0
        ff, fb = np.array([a]), np.array([b])
        lf = lb = 0
        while len(ff) and len(fb) and lf + lb < 40:
            wf = int((self.out_ptr[ff + 1] - self.out_ptr[ff]).sum())
            wb = int((self.in_ptr[fb + 1] - self.in_ptr[fb]).sum())
            if wf <= wb:
                lf += 1
                ff = self._grow(self.out_ptr, self.out_idx, ff, cf, df, lf, ok, pf)
                new = ff
            else:
                lb += 1
                fb = self._grow(self.in_ptr, self.in_idx, fb, cb, db, lb, ok, pb)
                new = fb
            meet = new[(df[new] >= 0) & (db[new] >= 0)]
            if len(meet):
                # 出会った節の費用は両側で数えているので 1 回分を引く。
                c = cf[meet] + cb[meet] - np.log2(4.0 + self.indeg[meet])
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
    def picks(self, k: int = 6, seed: int | None = None) -> list[dict]:
        """行き先の候補: ほどほどに知られた記事を、銀河が偏らないように選ぶ。"""
        rng = np.random.default_rng(seed)
        ok = np.flatnonzero((self.indeg >= 60) & (self.indeg <= 4000)
                            & (self.outdeg >= 25) & ~self.cross & self.pickable)
        if len(ok) == 0:
            ok = np.arange(self.n)
        g = self.galaxy[ok]
        p = 1.0 / np.sqrt(np.bincount(g)[g])
        k = min(k, len(ok))
        return [self.brief(i) for i in rng.choice(ok, k, replace=False, p=p / p.sum())]
