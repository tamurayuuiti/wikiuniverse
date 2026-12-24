# wu/atlas/naming.py — 表示名の規則(銀河・記事)
#
# 責務:
# - 記事の種別判定(年・日付・一覧などの「交差点」記事)。
# - 銀河の表示名: 名前の重複と、主題名として読めない名前を代表記事で補う。
# - 分野(銀河団のまとまりと色)と、銀河団の名前の設定読み込み。
#
# 注意:
# - カタログ(data/final/)の name は変更しない。ここは表示だけの層である。
# - 分野の一覧は configs/fields.json、銀河団の名前と分野は configs/macros.json が正。
#   macro_id は分割をやり直すたびに変わるため使わず、目印の記事で結びつける
#   (目印の入らなかった銀河団は代表記事の名前と「その他」になる)。

from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter
from pathlib import Path

CONFIGS = Path(__file__).resolve().parents[2] / "configs"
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


def load_fields(configs: Path = CONFIGS) -> tuple[list[dict], list[dict]]:
    """(分野の一覧, 銀河団の設定 {label, field, size, anchors})。

    分野の末尾は必ず「その他」。銀河団の field は分野の index に直してある。
    """
    with open(configs / "fields.json", encoding="utf-8") as f:
        fields = [{k: ent[k] for k in ("key", "name", "color")} for ent in json.load(f)["fields"]]
    at = {f["key"]: i for i, f in enumerate(fields)}
    with open(configs / "macros.json", encoding="utf-8") as f:
        known = [{**ent, "field": at[ent["field"]]} for ent in json.load(f)["macros"]]
    return [*fields, dict(OTHER)], known


def place_macros(known: list[dict], macro_of: dict[str, int]
                 ) -> tuple[dict[int, str], dict[int, int]]:
    """銀河団の設定を、今の分割の銀河団へ結びつける: (macro_id → 名前, macro_id → 分野)。

    macro_of は目印の記事名 → いま属する macro_id。名前は、互いに相手がいちばん多くの
    目印を分け合う組にだけ付ける(分かれた銀河団の両方に同じ名前を付けない)。
    目印は元の大きさ(size)で重みを付ける(大きな銀河団に吸収された小さな銀河団の
    名前と分野が、全体のものにならないように)。
    """
    votes: dict[int, Counter] = {}
    for k, ent in enumerate(known):
        for t in ent["anchors"]:
            if t in macro_of:
                votes.setdefault(macro_of[t], Counter())[k] += (
                    ent["size"] / len(ent["anchors"]))
    home = {}      # 設定 → 目印がいちばん多く入った銀河団
    for k in range(len(known)):
        got = [(c[k], -m) for m, c in votes.items() if c[k]]
        if got:
            home[k] = -max(got)[1]
    label, field = {}, {}
    for m, c in votes.items():
        top = min(c, key=lambda k: (-c[k], k))
        if home[top] == m:
            label[m] = known[top]["label"]
        by_field = Counter()
        for k, v in c.items():
            by_field[known[k]["field"]] += v
        field[m] = min(by_field, key=lambda f: (-by_field[f], f))
    return label, field
