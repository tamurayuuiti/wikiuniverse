# wu/atlas/build.py — アトラスの出版(data/atlas/)
#
# 責務:
# - 座標 run + 銀河カタログ + 記事間リンクから、ビューアの公開面を生成する。
#     universe.json  分野・銀河団・銀河の台帳(1 回の fetch で宇宙が描ける)
#     stars.bin      全記事の位置と明るさ(星)
#     index/         サーバが mmap する検索・リンクの索引(ブラウザへは配らない)
#
# 注意:
# - 記事の公開番号 = 星番号(star id)。銀河順、銀河内は被リンクの多い順。
#   銀河 g の星は offset[g] .. offset[g+1]-1 で、銀河内の先頭ほど有名な記事。
#   索引・API・ビューアはすべてこの番号で通す(page_id は使わない)。
# - stars.bin の契約(little-endian):
#     magic "WUA1" / u32 n / i16 n×3(銀河中心からの相対位置 / 半径 × 32767)/
#     u8 n(明るさ: 被リンク数の対数)
#   形式を変えるときは SCHEMA_VERSION と viewer/src/data/atlas.ts を同時に改める。
# - リンクは本文リンク(body_edges)を優先する。ナビボックス由来の機械的な
#   リンクが混じらず、「記事が言及している」という意味が保たれるため。
#   未生成なら pagelinks のグラフで代替し、meta.link_source に記録する。

from __future__ import annotations

import json
import os
import time
from concurrent.futures import ProcessPoolExecutor

import numpy as np

from ..dumpio import now_iso, write_json
from ..paths import Dirs
from ..stats import load_titles
from . import naming, seats, shape

SCHEMA_VERSION = 1
MAGIC = b"WUA1"


def _csr(src: np.ndarray, dst: np.ndarray, n: int):
    """重複の無い (src, dst) から CSR(行内は dst 昇順)を作る。"""
    key = src.astype(np.int64) * n + dst
    key.sort()
    keep = np.ones(len(key), bool)
    keep[1:] = key[1:] != key[:-1]
    key = key[keep]
    ptr = np.zeros(n + 1, np.int64)
    np.cumsum(np.bincount(key // n, minlength=n), out=ptr[1:])
    return ptr, (key % n).astype(np.int32)


def _load_links(dirs: Dirs, ids: np.ndarray, source: str):
    """(出所, src, dst)。端点は compact idx。記事表に無い端点の行は捨てる。"""
    body = dirs.graph / "edges_body_directed.bin"
    if source == "auto":
        source = "body" if body.exists() else "pagelinks"
    path = body if source == "body" else dirs.edges_bin
    E = np.fromfile(path, dtype=np.int32).reshape(-1, 2)
    lut = np.full(int(max(ids.max(), E.max(initial=0))) + 1, -1, np.int32)
    lut[ids] = np.arange(len(ids), dtype=np.int32)
    s, d = lut[E[:, 0]], lut[E[:, 1]]
    ok = (s >= 0) & (d >= 0) & (s != d)
    return source, s[ok], d[ok]


def _macro_labels(dirs: Dirs, mac: dict, known: dict[int, str]) -> list[str]:
    labels = [naming.display(str(t).split(",")[0][:16]) for t in mac["rep_titles"]]
    for m, label in known.items():
        labels[m] = label
    path = dirs.final / "macro_label_overrides.json"
    if path.exists():
        with open(path, encoding="utf-8") as f:
            for ent in json.load(f).get("macros", []):
                lbl = str(ent.get("label") or "").strip()
                if lbl and int(ent["macro_id"]) < len(labels):
                    labels[int(ent["macro_id"])] = lbl
    return labels


def _reps(title, cross, own_in, indeg, offset, k: int = 10) -> list[list[int]]:
    """銀河らしさで選ぶ代表記事: 銀河内からよく参照され、外からの参照に偏らない。"""
    score = own_in * (own_in / (indeg + 8.0))
    score[cross] = 0
    out = []
    for g in range(len(offset) - 1):
        s, e = int(offset[g]), int(offset[g + 1])
        o = np.argsort(-score[s:e], kind="stable")[:k]
        o = [int(s + i) for i in o if score[s + i] > 0]
        if not o and e > s:   # 銀河内リンクが無い: 交差点でない最も有名な記事
            o = [int(s + np.argmin(cross[s:e]))]
        out.append(o)
    return out


def _seat(task):
    P, g, medium = task
    form, of, seat = seats.assign(P, g, medium)
    keep = (shape.neighbour_recall(P, seat[of])
            if len(P) >= shape.SPIRAL_MIN and g % 8 == 0 else None)   # 保持率は標本で足りる
    return form, of, np.clip(np.rint(seat[of] * 32767), -32767, 32767).astype(np.int16), keep


def _seat_all(P, C, R, offset, medium):
    """全銀河の (形, 記事ごとの席の番号, 星の位置, 近傍保持率)。"""
    tasks = ((((P[s:e] - C[g]) / R[g]), g, medium[g])
             for g, (s, e) in enumerate(zip(offset, offset[1:])))
    if len(P) < 50_000:
        done = list(map(_seat, tasks))
    else:
        with ProcessPoolExecutor(max(1, min(6, (os.cpu_count() or 2) - 2))) as pool:
            done = list(pool.map(_seat, tasks, chunksize=16))
    forms, of, pos, keep = zip(*done)
    known = [(k, len(p)) for k, p in zip(keep, of) if k is not None]
    recall = sum(k * m for k, m in known) / sum(m for _, m in known) if known else None
    return forms, np.concatenate(of).astype(np.int32), np.concatenate(pos), recall


def main(a) -> None:
    import pyarrow.parquet as pq

    t0 = time.time()
    dirs = Dirs(a.base)
    out = dirs.ensure(dirs.atlas)
    idx = dirs.ensure(dirs.atlas / "index")

    def log(m):
        print(f"[atlas] {m} ({time.time() - t0:.0f}s)", flush=True)

    ids = np.load(dirs.article_ids)
    n = len(ids)
    memb = np.load(dirs.community_full / f"membership_{a.galaxy_tag}.npy")
    G = int(memb.max()) + 1
    lay = dirs.layout_run(a.run)
    gpos = pq.read_table(lay / "galaxy_positions.parquet").to_pydict()
    mpos = pq.read_table(lay / "macro_positions.parquet").to_pydict()
    cat = pq.read_table(dirs.final / "galaxies.parquet").to_pydict()
    mac = pq.read_table(dirs.final / "macros.parquet").to_pydict()
    apos = pq.read_table(lay / "article_positions.parquet")
    if not np.array_equal(apos.column("page_id").to_numpy(), ids):
        raise RuntimeError("article_positions の並びが記事表と一致しません"
                           "(layout_local を作り直してください)")

    # ---- リンク → 次数 → 星番号
    source, src, dst = _load_links(dirs, ids, a.links)
    indeg0 = np.bincount(dst, minlength=n)
    order = np.lexsort((ids, -indeg0, memb))        # star id → compact idx
    star = np.empty(n, np.int32)
    star[order] = np.arange(n, dtype=np.int32)      # compact idx → star id
    gal = memb[order].astype(np.int32)
    offset = np.searchsorted(gal, np.arange(G + 1))
    src, dst = star[src], star[dst]
    out_ptr, out_idx = _csr(src, dst, n)
    in_ptr, in_idx = _csr(dst, src, n)
    del src, dst
    indeg = np.diff(in_ptr)
    log(f"links: {source} {len(out_idx):,} 本 / 記事 {n:,} / 銀河 {G:,}")

    # ---- タイトルと検索索引
    pid, tcol = load_titles(dirs.parsed)
    at = np.searchsorted(pid, ids[order])
    title = [t.as_py() for t in tcol.take(at)] if hasattr(tcol, "take") \
        else [tcol[int(i)].as_py() for i in at]
    enc = [t.encode("utf-8") for t in title]
    nrm = [naming.normalize(t).encode("utf-8") for t in title]
    for name, col in (("titles", enc), ("norm", nrm)):
        off = np.zeros(n + 1, np.int64)
        np.cumsum([len(x) + 1 for x in col], out=off[1:])
        (idx / f"{name}.txt").write_bytes(b"\n".join(col) + b"\n")
        np.save(idx / f"{name}_off.npy", off)
    cross = np.fromiter((naming.is_crossroad(t) for t in title), bool, n)
    log(f"titles: 交差点の記事 {int(cross.sum()):,}")

    # ---- 別名(リダイレクト)の完全一致表: ハッシュ → 星番号
    z = np.load(dirs.parsed / "ns0_all_hashes.npz")
    h, hp = z["hashes"], z["page_ids"]
    rd = np.load(dirs.parsed / "rd_map.npz")
    if len(rd["rd_from"]):
        j = np.clip(np.searchsorted(rd["rd_from"], hp), 0, len(rd["rd_from"]) - 1)
        hp = np.where(rd["rd_from"][j] == hp, rd["rd_final"][j], hp)
    j = np.clip(np.searchsorted(ids, hp), 0, n - 1)
    ok = ids[j] == hp
    np.save(idx / "alias_hash.npy", h[ok])
    np.save(idx / "alias_star.npy", star[j[ok]])

    for name, arr in (("out_ptr", out_ptr), ("out_idx", out_idx),
                      ("in_ptr", in_ptr), ("in_idx", in_idx),
                      ("galaxy", gal), ("crossroad", cross),
                      ("page_id", ids[order].astype(np.int64))):
        np.save(idx / f"{name}.npy", arr)

    # ---- 星の位置(銀河の形づくり)
    P = np.stack([apos.column(c).to_numpy() for c in "xyz"], axis=1)[order]
    C = np.stack([np.asarray(gpos[c], np.float64) for c in "xyz"], axis=1)
    R = np.maximum(np.asarray(gpos["radius"], np.float64), 0.5)
    klass = [str(c) for c in cat["display_class"]]
    forms, seat, pos, recall = _seat_all(P, C, R, offset, [k == "medium" for k in klass])
    np.save(idx / "seat.npy", seat)
    (idx / "forms.bin").write_bytes(seats.encode_forms(forms))
    mag = np.rint(255 * np.log2(1 + indeg) / np.log2(2 + indeg.max())).astype(np.uint8)
    with open(out / "stars.bin", "wb") as f:
        f.write(MAGIC + np.uint32(n).tobytes())
        f.write(pos.astype("<i2").tobytes())
        f.write(mag.tobytes())
    log("stars.bin")

    # ---- 台帳
    owner = np.repeat(np.arange(n, dtype=np.int32), indeg)
    inside = gal[in_idx] == gal[owner]
    own_in = np.bincount(owner[inside], minlength=n).astype(np.float64)
    del owner, inside
    reps = _reps(title, cross, own_in, indeg, offset)
    # 「行き先の提案」に成人向けの銀河を出さない(検索や探索では隠さない)。
    adult = np.array([any(naming.is_adult(title[i]) for i in r) for r in reps])
    np.save(idx / "pickable.npy", ~adult[gal])
    labels = naming.galaxy_labels(cat["name"], cat["name_source"],
                                  cat["rep_titles"],
                                  [[title[i] for i in r] for r in reps])
    fields, known = naming.load_fields()
    macro_id = np.asarray(cat["macro_id"], np.int64)
    marks = {t for ent in known for t in ent["anchors"]}
    label_of, field_of = naming.place_macros(
        known, {t: int(macro_id[gal[i]]) for i, t in enumerate(title)
                if t in marks and macro_id[gal[i]] >= 0})
    mlabel = _macro_labels(dirs, mac, label_of)
    eff = [i for i in range(len(mac["macro_id"])) if not mac["is_dust"][i]]
    mrow = {m: k for k, m in enumerate(eff)}
    lost = [ent["label"] for ent in known if ent["label"] not in label_of.values()]
    log(f"銀河団: 名前 {len(label_of)}/{len(eff)} 分野 {len(field_of)}/{len(eff)}"
        + (f" / 行き先の無い名前: {'、'.join(lost)}" if lost and label_of else ""))
    for m in sorted(eff, key=lambda m: -mac["n_articles"][m]):
        if label_of and mac["n_articles"][m] >= 100 and m not in label_of:
            log(f"  configs/macros.json に無い銀河団: {mlabel[m]}({mac['n_articles'][m]:,} 記事, "
                f"分野 {fields[field_of.get(m, len(fields) - 1)]['name']})")
    size = np.asarray(cat["n_articles"], np.float64)
    near = []
    # 年や日付ばかりの銀河は、どことも繋がるので「となり」には挙げない。
    calendar = [bool(offset[g + 1] > offset[g]) and
                all(map(naming.is_date, title[offset[g]:min(offset[g] + 3, offset[g + 1])]))
                for g in range(G)]
    for g in range(G):
        nb = [x.split(":") for x in str(cat["top_neighbors"][g] or "").split(",") if x]
        nb = sorted(((int(b), float(w) / np.sqrt(size[int(b)])) for b, w in nb),
                    key=lambda t: -t[1])
        near.append([b for b, _ in nb if not calendar[b]][:6])
    r2 = lambda v: round(float(v), 2)  # noqa: E731
    universe = {
        "meta": {"schema_version": SCHEMA_VERSION, "generated_at": now_iso(),
                 "layout_run": a.run, "galaxy_tag": a.galaxy_tag,
                 "link_source": source, "n_articles": n,
                 "n_links": int(len(out_idx)), "max_in": int(indeg.max()),
                 "quality": {"shape_neighbour_recall10":
                             None if recall is None else round(recall, 4)}},
        "fields": fields,
        "macros": [{"id": m, "x": r2(mpos["x"][m]), "y": r2(mpos["y"][m]),
                    "z": r2(mpos["z"][m]), "r": r2(mpos["radius"][m]),
                    "n": int(mac["n_articles"][m]), "label": mlabel[m],
                    "field": field_of.get(m, len(fields) - 1)} for m in eff],
        "galaxies": [{"x": r2(C[g, 0]), "y": r2(C[g, 1]), "z": r2(C[g, 2]),
                      "r": r2(R[g]), "macro": mrow.get(int(cat["macro_id"][g]), -1),
                      "start": int(offset[g]), "n": int(offset[g + 1] - offset[g]),
                      "kind": klass[g], "label": labels[g],
                      "reps": [[i, naming.display(title[i])] for i in reps[g][:8]],
                      "near": near[g]} for g in range(G)],
    }
    with open(out / "universe.json", "w", encoding="utf-8") as f:
        json.dump(universe, f, ensure_ascii=False, separators=(",", ":"))
    write_json(str(out / "atlas_meta.json"),
               {**universe["meta"], "secs": round(time.time() - t0, 1),
                "n_galaxies": G, "n_macros": len(eff),
                "stars_bytes": os.path.getsize(out / "stars.bin")})
    log(f"done: 近傍保持率 {universe['meta']['quality']}")
