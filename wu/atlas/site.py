# wu/atlas/site.py — 静的サイト用データの生成(data/site/)
#
# 責務:
# - 公開面(data/atlas/)を、計算するサーバが無くても使える形へ書き直す。
#   検索・関連記事・航路はブラウザ(viewer/src/data/site/)が、必要な小片だけを
#   読んで解く。リンクは 1 本も間引かない。
# - ビルド済みの静的サイト版ビューア(viewer/dist-site)を同じ場所へ置く。
#
# 形式(整数は可変長 varint か little-endian。圧縮は raw deflate):
#   site.json            形式の版・データの版・元のダンプの日付・各ファイルの大きさ
#   d/<版>/universe.json 台帳(公開面と同じもの)
#   d/<版>/pos.<k>.bin   星の位置の上位バイト。明るい順に区切り、先頭だけで宇宙が見える
#   d/<版>/fine.bin      星の位置の下位バイト(圧縮なし、記事番号順に 3 バイトずつ)。
#                        近づいた銀河の分だけを読む
#   d/<版>/{in,out}deg.bin, cross.bin, hop.bin   表(全記事ぶんを一度に読む)
#   d/<版>/picks.json    行き先の候補
#   d/<版>/<棚>.idx, <棚>.<k>.bin                棚 = 行を小片にまとめたもの
#     棚: rel 関連記事   name 記事名   pop 有名な順の検索用の名前
#         gram 2 文字の組 → pop の小片   abc 五十音(バイト)順の検索用の名前
#         alias 別名の照合表
#         two 2 歩先の表。よく知られていてリンクの多い記事(両端に選ばれやすく、探すのに
#         手間のかかる記事)について、2 歩で行ける記事と、そこへの途中の記事の重みの最小値。
#         航路の探索で、つながりうる所だけを読むための見積もりに使う。重みは TWO_STEP
#         刻みの TWO_LEVELS 段階に丸め(切り捨て)、段階ごとに記事の番号を並べる
#   d/<版>/{out,in}.idx, .<k>.bin   記事のリンク(星番号)。行を圧縮せずに続け、固定長の
#     ブロックに切ったもの。航路は散らばった短い行を大量に読むので、1 行のために読む
#     量を最小にする。位置は番号から計算できるので、目次はブロックごとの行数だけで済む。
#     ブロックの先頭 2 バイト = そのブロックで始まる最初の行の位置(無ければ終端)。
#
# 注意:
# - 読み手は viewer/src/data/site/。形式を変えるときは FORMAT と両方を改める。
# - 1 ファイルは FILE_MAX 以下、小片はファイルをまたがない(配信先の上限と、
#   部分取得(Range)が使えない配信先で丸ごと読むときの負担を抑えるため)。
# - 関連記事は「どの記事か」だけを保存する。点数・理由・つながりは query.related と
#   同じ式でブラウザが計算し直す。選び方の式を変えるときは両方を直す。

from __future__ import annotations

import hashlib
import json
import os
import shutil
import time
import zlib
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from ..paths import Dirs
from . import naming
from .query import RELATED, SHARED_CAP, SHARED_MAX, Atlas, _gather

FORMAT = 3
FILE_MAX = 8_000_000
PIECE = 2900          # 小片の、圧縮前のおおよその大きさ
BLOCK = 512           # リンクのブロックの大きさ(先頭の 2 バイトを含む)
POP_PIECE = 30_000    # pop は端から順に読むので大きめにする
SITE_MAX = 1_000_000_000   # GitHub Pages の上限
TOP = 9               # abc の小片ごとに覚える上位の数(検索の表示 8 件 + 1)
PICKS = 2048
ALIAS_BITS = 12
TWO_IN, TWO_OUT = 900, 100   # 2 歩先の表を持つ記事の、被リンク数とリンク数の下限
TWO_STEP, TWO_LEVELS = 3, 4    # 重みの刻みと段階の数(粗くても、読む量はほとんど増えない)
POS_CUTS = (65_536, 262_144)   # 以降は POS_STEP 個ずつ
POS_STEP = 262_144
DIST = Path(__file__).resolve().parents[2] / "viewer" / "dist-site"


# ---- 符号 -------------------------------------------------------------------

def deflate(b: bytes) -> bytes:
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    return c.compress(b) + c.flush()


def widths(x: np.ndarray) -> np.ndarray:
    k = np.ones(len(x), np.int64)
    for s in (7, 14, 21, 28):
        k += (x >> s) > 0
    return k


def varints(x) -> bytes:
    """0 以上 2^32 未満の整数列 → 可変長(7bit ずつ、下位から)。"""
    x = np.asarray(x, np.int64)
    k = widths(x)
    at = np.concatenate([[0], np.cumsum(k)])
    b = np.zeros(at[-1], np.uint8)
    for j in range(5):
        m = k > j
        b[at[:-1][m] + j] = ((x[m] >> (7 * j)) & 127) | ((k[m] > j + 1) * 128)
    return b.tobytes()


def zigzag(x: np.ndarray) -> np.ndarray:
    return np.where(x >= 0, 2 * x, -2 * x - 1)


def u24(x) -> bytes:
    return np.asarray(x, "<u4").view(np.uint8).reshape(-1, 4)[:, :3].tobytes()


def cut(sizes: np.ndarray, limit: int) -> np.ndarray:
    """続いた行を、大きさの合計が limit に届くたびに区切る(境界の行番号の列)。"""
    at = np.concatenate([[0], np.cumsum(sizes)])
    cuts, i, n = [0], 0, len(sizes)
    while i < n:
        i = min(max(int(np.searchsorted(at, at[i] + limit, "left")), i + 1), n)
        cuts.append(i)
    return np.array(cuts, np.int64)


class Shelf:
    """小片の列をファイルへ書く。各小片が何行を持つかは idx に入れる。"""

    def __init__(self, root: Path, name: str):
        self.root, self.name = root, name
        self.rows, self.sizes, self.files = [], [], []
        self._f = None

    def add(self, rows: int, payload: bytes) -> None:
        b = deflate(payload)
        if self._f is None or (self.files[-1] and self.files[-1] + len(b) > FILE_MAX):
            self._close()
            self._f = open(self.root / f"{self.name}.{len(self.files)}.bin", "wb")
            self.files.append(0)
        self._f.write(b)
        self.files[-1] += len(b)
        self.rows.append(rows)
        self.sizes.append(len(b))

    def _close(self) -> None:
        if self._f:
            self._f.close()

    def done(self) -> tuple[str, list[int]]:
        self._close()
        (self.root / f"{self.name}.idx").write_bytes(
            deflate(varints([len(self.rows), *self.rows, *self.sizes])))
        return self.name, self.files


class Blocks:
    """続いた行を固定長のブロックに切ってファイルへ書く(行はブロックをまたいでよい)。"""

    def __init__(self, root: Path, name: str, block: int):
        self.root, self.name, self.block, self.body = root, name, block, block - 2
        self.per_file = FILE_MAX // block
        self.count = []                         # ブロックごとの、そこで始まる行の数
        self._rest = np.zeros(0, np.uint8)      # まだブロックに満たない分と、その中の行の始まり
        self._starts = np.zeros(0, np.int64)
        self._f = None

    def add(self, body: bytes, starts: np.ndarray) -> None:
        """続きの行。starts = body の中での各行の始まり。"""
        self._starts = np.concatenate([self._starts, starts + len(self._rest)])
        self._rest = np.concatenate([self._rest, np.frombuffer(body, np.uint8)])
        self._flush()

    def _flush(self) -> None:
        """たまった分から、満ちたブロックを書き出す。"""
        k = len(self._rest) // self.body
        edge = np.arange(k + 1) * self.body
        i = np.searchsorted(self._starts, edge)
        count = np.diff(i)
        first = np.append(self._starts, 0)[i[:-1]] - edge[:-1]
        out = np.empty((k, self.block), np.uint8)
        out[:, :2] = np.where(count > 0, first, self.body).astype("<u2").view(np.uint8).reshape(k, 2)
        out[:, 2:] = self._rest[:edge[-1]].reshape(k, self.body)
        while len(out):
            room = -len(self.count) % self.per_file
            if room == 0:
                self._close()
                self._f = open(self.root / f"{self.name}.{len(self.count) // self.per_file}.bin", "wb")
                room = self.per_file
            out[:room].tofile(self._f)
            self.count += count[:room].tolist()
            out, count = out[room:], count[room:]
        self._rest, self._starts = self._rest[edge[-1]:], self._starts[i[-1]:] - edge[-1]

    def _close(self) -> None:
        if self._f:
            self._f.close()

    def done(self) -> tuple[str, list[int]]:
        self._rest = np.append(self._rest, np.zeros(-len(self._rest) % self.body, np.uint8))
        self._flush()
        self._close()
        n = len(self.count)
        (self.root / f"{self.name}.idx").write_bytes(deflate(varints([n, *self.count])))
        return self.name, [min(self.per_file, n - i) * self.block for i in range(0, n, self.per_file)]


# ---- 棚 ---------------------------------------------------------------------

def _links(root, out, name, block):
    """リンクの行: 本数、自分の番号との差、以降は昇順の差分。"""
    at = Atlas(root)
    ptr, idx = (at.out_ptr, at.out_idx) if name == "out" else (at.in_ptr, at.in_idx)
    shelf = Blocks(out, name, block)
    for s in range(0, at.n, 50_000):
        e = min(at.n, s + 50_000)
        v = np.asarray(idx[ptr[s]:ptr[e]], np.int64)
        own = np.repeat(np.arange(e - s), np.diff(ptr[s:e + 1]))
        o = np.lexsort((v, own))
        v, own = v[o], own[o]
        first = np.ones(len(v), bool)
        first[1:] = own[1:] != own[:-1]
        x = np.diff(v, prepend=0)
        x[first] = zigzag(v[first] - own[first] - s)
        at_row = ptr[s:e] - ptr[s]
        x = np.insert(x, at_row, np.diff(ptr[s:e + 1]))     # 各行の前に本数を置く
        w = np.concatenate([[0], np.cumsum(widths(x))])
        shelf.add(varints(x), w[at_row + np.arange(e - s)])
    return shelf.done()


def _names(root, out, piece):
    at = Atlas(root)
    shelf, buf = Shelf(out, "name"), bytes(at.t_buf)
    c = cut(np.diff(at.t_off), int(piece * 0.7))    # 少しずつ散らばって要るので小さめにする
    for i, j in zip(c, c[1:]):
        shelf.add(j - i, buf[at.t_off[i]:at.t_off[j] - 1])
    return shelf.done()


def _norms(at) -> list[bytes]:
    return at.norm[1:].split(b"\n")[:at.n]


def _popular(root, out, piece, row_piece):
    """有名な順の名前と、その 2 文字索引(部分一致の検索)。"""
    at = Atlas(root)
    norm = _norms(at)
    names = [norm[i] for i in np.argsort(-at.indeg, kind="stable").tolist()]
    c = cut(np.array([len(t) + 1 for t in names]), piece)
    pop, count, grams = Shelf(out, "pop"), len(c) - 1, {}
    for k, (i, j) in enumerate(zip(c, c[1:])):
        pop.add(j - i, b"\n".join(names[i:j]))
        seen = set()
        for t in names[i:j]:
            u = t.decode("utf-8")
            seen.update(u[x:x + 2] for x in range(len(u) - 1))
        for g in seen:
            grams.setdefault(g, []).append(k)
    keys = sorted((g.encode("utf-8"), g) for g in grams)
    rows, bits = [], (count + 7) // 8
    for _, g in keys:
        v = np.array(grams[g])
        head = varints([len(v)])
        if len(v) < bits:
            rows.append(head + varints(np.diff(v, prepend=0)))
        else:
            has = np.zeros(count, np.uint8)
            has[v] = 1
            rows.append(head + np.packbits(has, bitorder="little").tobytes())
    gram = Shelf(out, "gram")
    c = cut(np.array([len(k) + 1 + len(r) for (k, _), r in zip(keys, rows)]), row_piece * 2)
    for i, j in zip(c, c[1:]):
        text = b"\n".join(k for k, _ in keys[i:j])
        gram.add(j - i, varints([len(text)]) + text + b"".join(rows[i:j]))
    (out / "gram.key").write_bytes(deflate(b"\n".join(keys[i][0] for i in c[:-1])))
    return [pop.done(), gram.done()]


def _sorted_names(root, out, piece):
    """名前順の棚(前方一致)。小片ごとに上位 TOP 件を abc.top に持つ。"""
    at = Atlas(root)
    norm = _norms(at)
    o = np.array(sorted(range(at.n), key=norm.__getitem__), np.int64)
    size = np.array([len(norm[i]) for i in o.tolist()], np.int64)
    score = np.log10(1.0 + at.indeg[o]) - 1.2 * np.log10(np.maximum(size, 1))
    c = cut(size + 4, piece * 2)
    shelf, top = Shelf(out, "abc"), []
    for i, j in zip(c, c[1:]):
        shelf.add(j - i, u24(o[i:j]) + b"\n".join(norm[k] for k in o[i:j].tolist()))
        best = i + np.lexsort((o[i:j], -score[i:j]))[:TOP]
        first = norm[o[i]]
        top.append(varints([len(first)]) + first
                   + varints([len(best), *np.stack([o[best], size[best]], 1).ravel()]))
    (out / "abc.top").write_bytes(deflate(b"".join(top)))
    return shelf.done()


def _aliases(root, out):
    """別名の照合表。ハッシュの上位 12bit で小片を選び、続く 32bit で照合する。"""
    at = Atlas(root)
    h, s = np.asarray(at.alias_hash), np.asarray(at.alias_star)
    lim = np.searchsorted(h >> np.uint64(64 - ALIAS_BITS), np.arange((1 << ALIAS_BITS) + 1))
    low = ((h >> np.uint64(32 - ALIAS_BITS)) & np.uint64(0xFFFFFFFF)).astype("<u4")
    shelf = Shelf(out, "alias")
    for i, j in zip(lim, lim[1:]):
        shelf.add(j - i, low[i:j].tobytes() + u24(s[i:j]))
    return shelf.done()


def _tables(root, out):
    """全記事ぶんを一度に読む小さな表と、星の位置、行き先の候補。"""
    at = Atlas(root)
    (out / "indeg.bin").write_bytes(deflate(varints(zigzag(np.diff(at.indeg, prepend=0)))))
    (out / "outdeg.bin").write_bytes(deflate(varints(at.outdeg)))
    (out / "cross.bin").write_bytes(
        deflate(np.packbits(at.cross, bitorder="little").tobytes()))

    # 銀河 → 銀河の最も易しい一歩(着く記事の被リンク数の最小)。話題をつたう道の見積もり用。
    G = len(at.macro)
    low = np.full(G * G, np.iinfo(np.int32).max, np.int32)
    for s in range(0, at.n, 100_000):
        e = min(at.n, s + 100_000)
        v = np.asarray(at.out_idx[at.out_ptr[s]:at.out_ptr[e]], np.int64)
        u = np.repeat(np.arange(s, e), np.diff(at.out_ptr[s:e + 1]))
        m = ~at.cross[u] & ~at.cross[v]
        np.minimum.at(low, at.galaxy[u[m]].astype(np.int64) * G + at.galaxy[v[m]],
                      at.indeg[v[m]].astype(np.int32))
    low = low.reshape(G, G)
    hop = []
    for r in low:
        g = np.flatnonzero(r < np.iinfo(np.int32).max)
        hop.append(varints([len(g)]) + varints(np.diff(g, prepend=0)) + varints(r[g]))
    (out / "hop.bin").write_bytes(deflate(b"".join(hop)))

    raw = np.memmap(Path(root) / "stars.bin", np.uint8, "r")
    pos = np.asarray(raw[8:8 + 6 * at.n]).reshape(at.n, 3, 2)
    mag = np.asarray(raw[8 + 6 * at.n:]).astype(np.int16)
    order = np.argsort(-mag, kind="stable")      # viewer の byBrightness と同じ順
    cuts = [0, *(c for c in POS_CUTS if c < at.n)]
    while cuts[-1] < at.n:
        cuts.append(min(at.n, cuts[-1] + POS_STEP))
    for k, (i, j) in enumerate(zip(cuts, cuts[1:])):
        (out / f"pos.{k}.bin").write_bytes(deflate(pos[order[i:j], :, 1].T.tobytes()))
    (out / "fine.bin").write_bytes(pos[:, :, 0].tobytes())

    picks = {key: [[b["id"], b["title"], b["galaxy"]]
                   for b in at.picks(PICKS, seed=1, known=known)]
             for key, known in (("any", False), ("known", True))}
    with open(out / "picks.json", "w", encoding="utf-8") as f:
        json.dump(picks, f, ensure_ascii=False, separators=(",", ":"))
    return cuts


# ---- 関連記事 ---------------------------------------------------------------

_W = {}


def _prepare_related(root, work):
    """関連記事の点数を 1 回の行列積で出すための行列を、計算の担当が共有する形で書く。

    行 = 共通点(先頭の n 行はリンク先として、次の n 行はリンク元として)と、直接の
    リンク(残りの n 行 = 単位行列)。列 = 相手。相手の大きさで先に割り、相手に
    ならない交差点は除いておく。
    """
    at = Atlas(root)
    norm = np.sqrt(at.outdeg + 2.0 * np.sqrt(at.indeg) + 25.0)
    ptr, idx = [np.zeros(1, np.int64)], []
    for p, i in ((at.in_ptr, at.in_idx), (at.out_ptr, at.out_idx),
                 (np.arange(at.n + 1), np.arange(at.n, dtype=np.int32))):
        keep = ~at.cross[i]
        ptr.append(np.concatenate([[0], np.cumsum(keep)])[p[1:]] + ptr[-1][-1])
        idx.append(np.asarray(i)[keep])
    idx = np.concatenate(idx)
    np.save(work / "ptr.npy", np.concatenate(ptr).astype(np.int32))   # 2^31 本まで
    np.save(work / "idx.npy", idx)
    np.save(work / "val.npy", 1.0 / norm[idx])


def _init_related(root, work):
    from scipy.sparse import csr_matrix
    at = Atlas(root)
    m = csr_matrix((3 * at.n, at.n))
    m.data, m.indices, m.indptr = (np.load(Path(work) / f"{k}.npy", mmap_mode="r")
                                   for k in ("val", "idx", "ptr"))
    _W.update(at=at, near=m, mark=np.zeros(at.n, bool))


def related_ids(s: int, e: int) -> list[np.ndarray]:
    """記事 s..e-1 の関連記事(昇順)。選び方は query.Atlas.related と同じ。"""
    from scipy.sparse import csr_matrix
    at, n, mark = _W["at"], _W["at"].n, _W["mark"]
    rows, parts = np.arange(s, e), []
    trust = 25.0 / (25.0 + at.outdeg[s:e])
    for k, (ptr, idx, deg, scale, direct) in enumerate((
            (at.out_ptr, at.out_idx, at.indeg, np.ones(e - s), 0.6),
            (at.in_ptr, at.in_idx, at.outdeg, trust, 0.4))):
        m, own = _gather(ptr, idx, rows)
        parts.append((m + 2 * n, own, np.full(len(m), direct)))
        ok = (deg[m] <= SHARED_CAP) & ~at.cross[m]
        m, own = m[ok], own[ok]
        for r in np.flatnonzero(np.bincount(own, minlength=e - s) > SHARED_MAX):
            at_r = np.flatnonzero(own == r)
            drop = at_r[np.argsort(deg[m[at_r]], kind="stable")[SHARED_MAX:]]
            keep = np.ones(len(m), bool)
            keep[drop] = False
            m, own = m[keep], own[keep]
        parts.append((m + k * n, own, scale[own] / np.log(2.0 + deg[m])))
    m, own, w = (np.concatenate(x) for x in zip(*parts))
    o = np.argsort(own, kind="stable")
    left = csr_matrix((w[o], m[o], np.searchsorted(own[o], np.arange(e - s + 1))),
                      shape=(e - s, 3 * n))
    near, res = left @ _W["near"], []
    for r in range(e - s):
        i, a, b = s + r, near.indptr[r], near.indptr[r + 1]
        j, v = near.indices[a:b], near.data[a:b]
        both = np.intersect1d(at.outs(i), at.ins(i), assume_unique=True)
        mark[both] = True
        v[mark[j]] *= 2
        mark[both] = False
        v[j == i] = 0
        if len(v) > RELATED:
            t = np.argpartition(-v, RELATED - 1)[:RELATED]
            j, v = j[t], v[t]
        res.append(np.sort(j[v > 0]).astype(np.int64))
    return res


def _encode_related(span):
    """関連記事の行: リンク先・リンク元なら(両者を合わせた表の)何番目か、ほかは番号の差。"""
    s, e = span
    at, blob, sizes = _W["at"], [], []
    for i, js in zip(range(s, e), related_ids(s, e)):
        u = np.union1d(at.outs(i), at.ins(i))
        k = np.searchsorted(u, js)
        hit = u[np.minimum(k, len(u) - 1)] == js if len(u) else np.zeros(len(js), bool)
        near, far = k[hit], js[~hit]
        x = np.concatenate([[len(near), len(far)], np.diff(near, prepend=0),
                            zigzag(np.diff(far, prepend=i))])
        b = varints(x)
        blob.append(b)
        sizes.append(len(b))
    return b"".join(blob), sizes


def _related(root, out, work, jobs, piece, log):
    at = Atlas(root)
    _prepare_related(root, work)
    # 有名な記事ほど重いので、手間がほぼ揃うように区切る。
    c = cut(np.minimum(at.indeg, 3000) + np.minimum(at.outdeg, 3000) + 20, 40_000)
    c = np.unique(np.concatenate([c, np.arange(0, at.n, 400), [at.n]]))
    shelf, t0, due = Shelf(out, "rel"), time.time(), 60
    with ProcessPoolExecutor(jobs, initializer=_init_related,
                             initargs=(root, work)) as pool:
        spans = list(zip(c[:-1].tolist(), c[1:].tolist()))
        for (_s, e), (blob, sizes) in zip(spans, pool.map(_encode_related, spans, chunksize=8)):
            w = np.concatenate([[0], np.cumsum(sizes)])
            k = cut(np.array(sizes), piece)
            for i, j in zip(k, k[1:]):
                shelf.add(j - i, blob[w[i]:w[j]])
            if time.time() - t0 > due:
                log(f"関連記事 {e / at.n:.0%}")
                due += 60
    return shelf.done()


# ---- 2 歩先の表 -------------------------------------------------------------

def _init_two(root):
    _W.update(at=Atlas(root))


def two_steps(a: int) -> tuple[np.ndarray, np.ndarray]:
    """a から 2 歩で行ける記事(昇順)と、途中の記事の重み log2(4 + 被リンク数) の最小値の段階。

    交差点は、途中にも行き先にも使わない。
    """
    at = _W["at"]
    mid = at.outs(a)
    mid = mid[~at.cross[mid]]
    to, own = _gather(at.out_ptr, at.out_idx, mid)
    level = np.minimum(np.log2(4.0 + at.indeg[mid]) // TWO_STEP, TWO_LEVELS - 1).astype(np.uint8)
    low = np.full(at.n, 255, np.uint8)
    np.minimum.at(low, to, level[own])
    low[at.cross] = 255
    low[a] = 255
    ids = np.flatnonzero(low < 255)
    return ids, low[ids]


def _encode_two(a: int) -> bytes:
    ids, low = two_steps(a)
    levels = [ids[low == k] for k in range(TWO_LEVELS)]
    return b"".join(varints([len(x)]) + varints(np.diff(x, prepend=0)) for x in levels)


def _two(root, out, jobs):
    """棚の小片 = 記事 1 件。小片の最初の行の番号が、その記事の番号になる。"""
    at, shelf = Atlas(root), Shelf(out, "two")
    ids = np.flatnonzero((at.indeg >= TWO_IN) & (at.outdeg >= TWO_OUT) & ~at.cross)
    ends = np.append(ids[1:], at.n)
    if len(ids) == 0 or ids[0] > 0:
        shelf.add(int(ids[0]) if len(ids) else at.n, varints([0] * TWO_LEVELS))   # 表の無い、先頭の記事たち
    with ProcessPoolExecutor(jobs, initializer=_init_two, initargs=(root,)) as pool:
        for a, e, b in zip(ids, ends, pool.map(_encode_two, ids.tolist(), chunksize=16)):
            shelf.add(int(e - a), b)
    return shelf.done()


# ---- 全体 -------------------------------------------------------------------

def copy_app(site: Path) -> bool:
    """ビルド済みの画面を data/site/ の直下へ置く(前の版の画面は消す)。"""
    if not (DIST / "index.html").exists():
        return False
    shutil.rmtree(site / "assets", ignore_errors=True)
    shutil.copytree(DIST, site, dirs_exist_ok=True)
    (site / ".nojekyll").touch()
    return True


def _dump_date(dirs: Dirs) -> str | None:
    """元にしたダンプの日付(画面の出典に示す)。記録が無ければ None。"""
    return json.loads(dirs.meta.read_text("utf-8")).get("dump_date") if dirs.meta.exists() else None


def main(a) -> None:
    t0 = time.time()
    dirs = Dirs(a.base)
    root, site = dirs.atlas, dirs.ensure(dirs.site)
    piece = getattr(a, "piece", None) or PIECE
    block = getattr(a, "block", None) or BLOCK

    def log(m):
        print(f"[site] {m} ({time.time() - t0:.0f}s)", flush=True)
    with open(root / "universe.json", encoding="utf-8") as f:
        meta = json.load(f)["meta"]
    version = hashlib.sha1(f"{FORMAT}:{piece}:{block}:{meta['generated_at']}".encode()).hexdigest()[:10]
    out, head = site / "d" / version, site / "site.json"
    if a.force or not head.exists() or json.loads(head.read_text("utf-8"))["version"] != version:
        head.unlink(missing_ok=True)   # 途中で止まった生成物を、完成品として配らない
        shutil.rmtree(site / "d", ignore_errors=True)
        work = dirs.ensure(site / "d" / "work")
        dirs.ensure(out)
        shutil.copyfile(root / "universe.json", out / "universe.json")
        jobs = a.jobs or max(1, min(12, (os.cpu_count() or 2) - 2))
        with ProcessPoolExecutor(min(jobs, 6)) as pool:
            tasks = [pool.submit(_links, root, out, "in", block),
                     pool.submit(_links, root, out, "out", block),
                     pool.submit(_popular, root, out, piece * POP_PIECE // PIECE, piece),
                     pool.submit(_sorted_names, root, out, piece),
                     pool.submit(_names, root, out, piece),
                     pool.submit(_aliases, root, out)]
            cuts = pool.submit(_tables, root, out)
            shelves = [x for t in tasks for x in
                       (t.result() if isinstance(t.result(), list) else [t.result()])]
            cuts = cuts.result()
        log("リンク・名前・星")
        shelves.append(_related(root, out, work, jobs, piece, log))
        shutil.rmtree(work)
        shelves.append(_two(root, out, jobs))
        head.write_text(json.dumps({
            "format": FORMAT, "version": version, "generated_at": meta["generated_at"],
            "pos": cuts, "block": block, "shelves": dict(shelves)}, separators=(",", ":")), "utf-8")
        log("関連記事・2 歩先の表")
    info, date = json.loads(head.read_text("utf-8")), _dump_date(dirs)
    if info.get("dump_date") != date:
        head.write_text(json.dumps({**info, "dump_date": date}, separators=(",", ":")), "utf-8")
    app = copy_app(site)
    total = sum(p.stat().st_size for p in site.rglob("*") if p.is_file())
    log(f"done: {total / 1e6:.0f} MB / 版 {version}")
    if not app:
        print("[site] 画面がまだありません: viewer/ で npm run build:site を実行してから、"
              "もう一度このステージを実行してください(データは作り直しません)")
    if total > SITE_MAX:
        print("[site] 注意: 合計が 1 GB(GitHub Pages の上限)を超えています")
