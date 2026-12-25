# wu/atlas/seats.py — 星の席: 位置を送らずに、番号から同じ宇宙を作る
#
# 責務:
# - 銀河の中の「席」の位置を、銀河番号・記事数・小さな濃淡の表だけから計算する。
#   画面側(viewer/src/data/site/seats.ts)が同じ式で席を作るので、位置は送らない。
# - 記事を、形づくり(shape.py)で決めた場所にいちばん近い席へ割り当てる。送るのは
#   「どの記事がどの席か」だけになる。
#
# 席の作り方(席の番号 k = 0..n-1 は、中心に近い順):
# - 半径は k から決まる(shape.py の順位変換と同じ式)。
# - 向きは、濃淡の表(半径の帯 × 向きの升目、4bit)に従って散らす。続いた 2^b 席ごとに
#   むらなく覆うよう、番号のビットを逆順にした値を使う。乱数は整数のハッシュで作る。
#
# 注意:
# - 式を変えるときは seats.ts と site.py の FORMAT も改める(一致は viewer/tests/site.check.ts)。
# - 割り当ては中心からの順位で約 CHUNK 個ずつに切って解く(全体では記事数の 3 乗かかる)。

from __future__ import annotations

from typing import NamedTuple

import numpy as np

from . import shape

BANDS, TURNS = 8, 24          # 円盤: 半径の帯 × 角度
SHELLS, TIERS, SIDES = 4, 3, 8   # 塊: 半径の帯 × 高さ × 角度
BLOB_MIN, SHELL_MIN = 40, 100    # 濃淡の表を持つ記事数と、半径の帯に分ける記事数の下限
SQUASH = np.array([1.0, 0.8, 0.5])
CHUNK = 1000


class Form(NamedTuple):
    """銀河ひとつの形。quat = 円盤の向き(無ければ None)、table = 濃淡(帯 × 升目、0..15)。"""
    disk: bool
    quat: np.ndarray | None
    table: np.ndarray | None


def table_shape(n: int, disk: bool) -> tuple[int, int] | None:
    if disk:
        return BANDS, TURNS
    if n < BLOB_MIN:
        return None
    return (SHELLS if n >= SHELL_MIN else 1), TIERS * SIDES


def is_disk(n: int, medium: bool) -> bool:
    return n >= shape.SPIRAL_MIN and not medium


# ---- 席の式(seats.ts と同じ) ------------------------------------------------

def _mix(x: np.ndarray) -> np.ndarray:
    x = x.astype(np.uint32)
    x = (x ^ (x >> np.uint32(16))) * np.uint32(0x7FEB352D)
    x = (x ^ (x >> np.uint32(15))) * np.uint32(0x846CA68B)
    return x ^ (x >> np.uint32(16))


def _noise(gid: int, k: np.ndarray, salt: int) -> np.ndarray:
    base = (gid * 0x9E3779B1 + salt * 0x85EBCA6B) & 0xFFFFFFFF
    return _mix((k.astype(np.uint64) + np.uint64(base)) & np.uint64(0xFFFFFFFF))


def _unit(gid: int, k: np.ndarray, salt: int) -> np.ndarray:
    return _noise(gid, k, salt) / 4294967296.0


def _even(gid: int, k: np.ndarray, bits: int) -> np.ndarray:
    """続いた 2^bits 席ごとに、0..1 をむらなく覆う値。"""
    r = np.zeros(len(k), np.uint32)
    for b in range(bits):
        r |= (((k >> b) & 1) << (bits - 1 - b)).astype(np.uint32)
    r ^= _noise(gid, k >> bits, 3) & np.uint32((1 << bits) - 1)
    return (r + _unit(gid, k, 4)) / float(1 << bits)


def _bits(n: int, disk: bool) -> int:
    """むらなく覆う席の数の目安(円盤は 2√n、塊は n^(2/3))の、2 の冪での桁数。"""
    want = 2 * n ** 0.5 if disk else n ** (2 / 3)
    b = 3
    while (1 << (b + 1)) <= want:
        b += 1
    return b


def _spread(table: np.ndarray, band: np.ndarray, u: np.ndarray) -> np.ndarray:
    """濃淡に従って散らした値(0 以上、升目の数未満)。升目の中は一様。"""
    out = np.empty(len(u))
    for b, row in enumerate(table):
        c = np.concatenate([[0], np.cumsum(row.astype(np.int64))])
        m = band == b
        x = u[m] * c[-1]
        i = np.searchsorted(c, x, "right") - 1
        out[m] = i + (x - c[i]) / row[i]
    return out


def frame(quat: np.ndarray) -> np.ndarray:
    """向き(int16 × 4)→ 円盤の基底(行 = 第 1 軸、第 2 軸、法線)。"""
    w, x, y, z = quat / np.linalg.norm(quat.astype(np.float64))
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)],
                     [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)],
                     [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)]])


def _quat(B: np.ndarray) -> np.ndarray:
    """基底 → 向き。q と -q は同じ向きなので、最も大きい成分を正にする。"""
    K = np.array([[B[0, 0] + B[1, 1] + B[2, 2], B[1, 2] - B[2, 1], B[2, 0] - B[0, 2], B[0, 1] - B[1, 0]],
                  [0, B[0, 0] - B[1, 1] - B[2, 2], B[0, 1] + B[1, 0], B[0, 2] + B[2, 0]],
                  [0, 0, B[1, 1] - B[0, 0] - B[2, 2], B[1, 2] + B[2, 1]],
                  [0, 0, 0, B[2, 2] - B[0, 0] - B[1, 1]]])
    q = np.linalg.eigh(K, UPLO="U")[1][:, -1]
    return np.rint(q * np.sign(q[np.argmax(np.abs(q))]) * 32767).astype(np.int16)


def positions(gid: int, n: int, form: Form) -> np.ndarray:
    """n 個の席の位置(銀河の中心が原点、半径が 1)。"""
    if n < 2:
        return np.zeros((n, 3))
    k = np.arange(n)
    q = (k + 0.5) / n
    u = _even(gid, k, _bits(n, form.disk))
    table = form.table
    cells = table.shape[1] if table is not None else (TURNS if form.disk else TIERS * SIDES)
    c = _spread(table, k * len(table) // n, u) if table is not None else u * cells
    if form.disk:
        rd = 0.03 + 0.92 * q ** 0.72
        th = 2 * np.pi * c / cells
        arms, wind = shape.swirl(gid)
        th = th - shape.grip(rd) / arms * np.sin(arms * th) + wind * np.log(rd + 0.12)
        h = 2 * _unit(gid, k, 2) - 1
        Q = np.stack([rd * np.cos(th), rd * np.sin(th), h * shape.thickness(rd)], axis=1)
        Q /= np.maximum(np.linalg.norm(Q, axis=1), 1.0)[:, None]
        return Q @ frame(form.quat)
    i = np.floor(c)
    z = 2 * ((i // SIDES + c - i) / TIERS) - 1
    ph = 2 * np.pi * (i % SIDES + _unit(gid, k, 2)) / SIDES
    s = np.sqrt(np.maximum(0.0, 1 - z * z))
    Q = np.stack([s * np.cos(ph), s * np.sin(ph), z], axis=1) * (0.97 * q ** 0.55)[:, None]
    if form.quat is not None:
        B = frame(form.quat)
        Q = (Q @ B.T * SQUASH) @ B
    return Q


# ---- 割り当て ---------------------------------------------------------------

def _rank(v: np.ndarray) -> np.ndarray:
    r = np.empty(len(v), np.int64)
    r[np.argsort(v, kind="stable")] = np.arange(len(v))
    return r


def _table(rank: np.ndarray, cell: np.ndarray, bands: int, cells: int) -> np.ndarray:
    """帯ごとの升目の濃さ(最も濃い升目が 15)。空の帯は一様にする。"""
    H = np.zeros((bands, cells))
    np.add.at(H, (rank * bands // len(rank), cell), 1)
    top = H.max(axis=1, keepdims=True)
    return np.rint(15 * np.divide(H, top, out=np.ones_like(H), where=top > 0)).astype(np.uint8)


def assign(P: np.ndarray, gid: int, medium: bool) -> tuple[Form, np.ndarray, np.ndarray]:
    """力学レイアウトの塊 → (形, 記事ごとの席の番号, 席の位置)。"""
    from scipy.optimize import linear_sum_assignment

    n = len(P)
    if n < 2:
        return Form(False, None, None), np.zeros(n, np.int64), np.zeros((n, 3))
    goal = shape.shape(P, gid, diffuse=medium)
    disk = is_disk(n, medium)
    L = P - np.median(P, axis=0)
    quat = _quat(shape._frame(L, gid)) if n >= shape.SPIRAL_MIN else None
    if disk:
        X = L @ frame(quat).T
        radius, turn = np.hypot(X[:, 0], X[:, 1]), (np.arctan2(X[:, 1], X[:, 0]) / (2 * np.pi)) % 1.0
        cell = np.minimum((turn * TURNS).astype(int), TURNS - 1)
    else:
        radius = np.linalg.norm(L, axis=1)
        z = L[:, 2] / np.maximum(radius, 1e-9)
        turn = (np.arctan2(L[:, 1], L[:, 0]) / (2 * np.pi)) % 1.0
        cell = (np.minimum(((z + 1) / 2 * TIERS).astype(int), TIERS - 1) * SIDES
                + np.minimum((turn * SIDES).astype(int), SIDES - 1))
    rank = _rank(radius)
    size = table_shape(n, disk)
    form = Form(disk, quat, _table(rank, cell, *size) if size else None)
    seat = positions(gid, n, form)
    of, order = np.empty(n, np.int64), np.argsort(rank)
    for part in np.array_split(np.arange(n), max(1, round(n / CHUNK))):
        stars = order[part]
        cost = ((goal[stars][:, None] - seat[part][None]) ** 2).sum(axis=2)
        i, j = linear_sum_assignment(cost)
        of[stars[i]] = part[j]
    return form, of, seat


# ---- 符号 -------------------------------------------------------------------

def encode_forms(forms: list[Form]) -> bytes:
    """円盤の向き(int16 × 4)を続けた後に、濃淡の表(2 升で 1 バイト)を続ける。"""
    quats = [f.quat.astype("<i2").tobytes() for f in forms if f.quat is not None]
    tables = [(t[:, ::2] | t[:, 1::2] << 4).tobytes() for t in (f.table for f in forms) if t is not None]
    return b"".join(quats + tables)


def decode_forms(b: bytes, sizes, medium) -> list[Form]:
    turned = [n >= shape.SPIRAL_MIN for n in sizes]
    quats = iter(np.frombuffer(b, "<i2", 4 * sum(turned)).reshape(-1, 4))
    at, out = 8 * sum(turned), []
    for n, m, t in zip(sizes, medium, turned):
        disk = is_disk(n, m)
        size, table = table_shape(n, disk), None
        if size:
            half = np.frombuffer(b, np.uint8, size[0] * size[1] // 2, at)
            table = np.stack([half & 15, half >> 4], axis=1).reshape(size)
            at += len(half)
        out.append(Form(disk, next(quats) if t else None, table))
    return out


def seat_bits(n: int) -> int:
    """n 個の席の番号を表す桁数。"""
    return int(n - 1).bit_length() if n > 1 else 0


def pack(values: np.ndarray, widths: np.ndarray) -> bytes:
    """値を、それぞれの桁数で隙間なく詰める(下位の桁から)。"""
    at = np.concatenate([[0], np.cumsum(widths)])
    bits = np.zeros(at[-1], np.uint8)
    for b in range(int(widths.max(initial=0))):
        m = widths > b
        bits[at[:-1][m] + b] = (values[m] >> b) & 1
    return np.packbits(bits, bitorder="little").tobytes()
