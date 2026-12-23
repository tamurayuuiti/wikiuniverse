# wu/audit/atlas.py — 公開面(data/atlas/)の整合監査(読み取り専用・再計算なし)
#
# 責務: 台帳・星・索引の件数と相互参照が契約(wu/atlas/build.py)どおりかを調べ、
#   「画面に出ない記事・リンクがおかしい」の原因がデータ側にあるかを切り分ける。
# 注意: 正準実行は python -m wu run audit_atlas。

from __future__ import annotations

import json

import numpy as np

from ..atlas.build import MAGIC, SCHEMA_VERSION
from ..atlas.query import Atlas
from ..paths import Dirs


def check(root) -> list[str]:
    """契約違反の一覧(空なら整合)。"""
    bad = []

    def need(ok, msg):
        if not ok:
            bad.append(msg)
    with open(root / "universe.json", encoding="utf-8") as f:
        U = json.load(f)
    at = Atlas(root)
    n = U["meta"]["n_articles"]
    need(U["meta"]["schema_version"] == SCHEMA_VERSION, "schema_version が不一致")
    raw = np.memmap(root / "stars.bin", np.uint8, "r")
    need(bytes(raw[:4]) == MAGIC, "stars.bin の識別子が不正")
    need(int(np.frombuffer(raw[4:8], "<u4")[0]) == n, "stars.bin の星の数が不一致")
    need(len(raw) == 8 + 7 * n, "stars.bin のサイズが不一致")
    P = np.frombuffer(raw[8:8 + 6 * n], "<i2").reshape(-1, 3) / 32767.0
    need(np.linalg.norm(P, axis=1).max(initial=0) <= 1.001, "銀河の球からはみ出す星がある")
    need(at.n == n, "索引の記事数が不一致")
    end = 0
    for g, x in enumerate(U["galaxies"]):
        need(x["start"] == end and at.g_start[g] == end, f"銀河 {g} の星番号が不連続")
        end = x["start"] + x["n"]
        need(all(x["start"] <= i < end for i, _ in x["reps"]), f"銀河 {g} の代表記事が範囲外")
        need(-1 <= x["macro"] < len(U["macros"]), f"銀河 {g} の銀河団が範囲外")
    need(end == n, "銀河の記事数の合計が不一致")
    need(all(0 <= m["field"] < len(U["fields"]) for m in U["macros"]), "分野が範囲外")
    for name, ptr, idx in (("out", at.out_ptr, at.out_idx), ("in", at.in_ptr, at.in_idx)):
        need(ptr[-1] == len(idx) == U["meta"]["n_links"], f"{name} リンクの総数が不一致")
        need(np.min(idx, initial=0) >= 0 and np.max(idx, initial=0) < n,
             f"{name} リンクの相手が範囲外")
    need(at.t_off[-1] == len(at.t_buf), "タイトル表のサイズが不一致")
    need(int((at.t_buf == 10).sum()) == n, "タイトルに改行が混入している")
    return bad


def main(a) -> int:
    root = Dirs(a.base).atlas
    bad = check(root)
    for m in bad[:a.limit]:
        print(f"[audit] NG: {m}")
    print(f"[audit] atlas: {'整合' if not bad else f'{len(bad)} 件の不整合'} ({root})")
    return 1 if bad else 0
