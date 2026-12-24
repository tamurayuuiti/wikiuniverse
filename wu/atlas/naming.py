# wu/atlas/naming.py — 表示名の規則(銀河・記事)
#
# 責務:
# - 記事の種別判定(年・日付・一覧などの「交差点」記事)。
# - 銀河の表示名: 名前の重複と、主題名として読めない名前を代表記事で補う。
# - 分野(銀河団のまとまりと色)の設定読み込み。
#
# 注意:
# - カタログ(data/final/)の name は変更しない。ここは表示だけの層である。
# - 分野の割り当ては configs/fields.json が正。macro_id は分割 run に依存する
#   ため、再分割したら見直す(未割り当ての銀河団は「その他」になる)。

from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter
from pathlib import Path

FIELDS_PATH = Path(__file__).resolve().parents[2] / "configs" / "fields.json"
OTHER = {"key": "other", "name": "その他", "color": "#9aa4b8"}

# ほとんどの記事と縁がある「交差点」。関連記事や航路に出すと面白みが消える。
_CROSSROAD = re.compile(
    r"^(紀元前)?\d+年(代)?(\D.*)?$|^\d+月(\d+日)?$|^(紀元前)?\d+世紀$"
    r"|^\d+年代$|一覧$|^(昭和|平成|令和|大正|明治)$|^\d+$"
    r"|^(ISBN|ISSN|PubMed|CiNii|NDL|VIAF|LCCN|GND|OCLC|JSTOR|ORCID)$"
    r"|識別子|^地理座標系$|^日本の郵便番号$|^ウェイバックマシン$"
    r"|^国立国会図書館$|^X_\(ソーシャル|^YouTube$|^ウィキデータ$|^Instagram$"
    r"|_\(元号\)$|^(天正|文禄|慶長|元和|寛永|永禄|元亀|弘治|大永|享禄|正保|慶安"
    r"|承応|明暦|万治|寛文|延宝|天和|貞享|元禄|宝永|正徳|享保|元文|寛保|延享|寛延"
    r"|宝暦|明和|安永|天明|寛政|享和|文化|文政|天保|弘化|嘉永|安政|万延|文久|元治"
    r"|慶応|応永|応仁|文明|明応|永正)$"
    r"|^(協定世界時|日本標準時|夏時間)$|^人口密度$")

# 主題名として読めないカテゴリ由来の名前。
_UNREADABLE = re.compile(r"ウィキプロジェクト|Least_concern|Near_Threatened"
                         r"|関連記事$|^[A-Za-z]+_[a-z_]+$", re.I)

_ADULT = re.compile(r"アダルトビデオ|AV女優|AV男優|ポルノ|成人向け")

_KATA = {c: c - 0x60 for c in range(0x30A1, 0x30F7)}


def is_crossroad(title: str) -> bool:
    """年・日付・一覧・識別子など、主題を持たない接続点の記事か。"""
    return bool(_CROSSROAD.search(title))


_DATE = re.compile(r"^(紀元前)?\d+(年|月|世紀)")


def is_date(title: str) -> bool:
    return bool(_DATE.match(title))


def is_adult(title: str) -> bool:
    return bool(_ADULT.search(title))


def display(title: str) -> str:
    return title.replace("_", " ")


def normalize(text: str) -> str:
    """検索用の正規化(全半角・大小文字・かな/カナ・空白の差を吸収する)。"""
    t = unicodedata.normalize("NFKC", text).lower().translate(_KATA)
    return re.sub(r"[\s_]+", "", t)


def galaxy_labels(names, sources, hubs, reps) -> list[str]:
    """銀河の表示名。

    hubs[g] は次数最大の記事(カタログの rep_titles)、reps[g] は銀河らしさで
    選んだ代表記事のタイトル列。
    """
    base = []
    for name, src, hub, rp in zip(names, sources, hubs, reps):
        name = str(name or "")
        top = [t.strip() for t in str(hub or "").split(", ") if t.strip()][:3]
        if src == "rep" and len(top) == 3 and all(map(is_date, top)):
            base.append("・".join(display(t) for t in top))  # 年代の銀河など
            continue
        readable = name and src != "rep" and not _UNREADABLE.search(name)
        if readable:
            base.append(display(name))
        elif rp:
            base.append("・".join(display(t) for t in rp[:2]))
        else:
            base.append(display(re.sub(r"等$", "", name)))
    dup = Counter(base)
    out = []
    for b, rp in zip(base, reps):
        if dup[b] > 1:
            extra = next((display(t) for t in rp if display(t) not in b), "")
            extra = re.sub(r" \(.*\)$", "", extra)
            b = f"{b}({extra})" if extra else b
        out.append(b)
    return out


def load_fields(path: Path = FIELDS_PATH) -> tuple[list[dict], dict[int, int]]:
    """(分野の一覧, macro_id → 分野 index)。末尾は必ず「その他」。"""
    fields, of = [], {}
    if path.exists():
        with open(path, encoding="utf-8") as f:
            for i, ent in enumerate(json.load(f)["fields"]):
                fields.append({k: ent[k] for k in ("key", "name", "color")})
                for m in ent["macros"]:
                    if m in of:
                        raise ValueError(f"fields.json: macro {m} が重複")
                    of[int(m)] = i
    fields.append(dict(OTHER))
    return fields, of
