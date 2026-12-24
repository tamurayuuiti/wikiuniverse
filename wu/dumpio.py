"""Wikimedia SQL ダンプのダウンロードとストリーミング解凍のヘルパ。"""
from __future__ import annotations

import gzip
import hashlib
import itertools
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor

DEFAULT_UA = "WikiGraphResearch/0.1 (https://example.org; research@example.org) python-urllib"
DUMP_HOST = "https://dumps.wikimedia.org/jawiki/"
RECORD = "dump.json"   # 取得したダンプの日付とファイルの台帳(dump/ 直下)

# キー → 保存名。中身がどの日付のものかは、保存名ではなく台帳(RECORD)が持つ。
FILES = {
    "page": "jawiki-latest-page.sql.gz",
    "redirect": "jawiki-latest-redirect.sql.gz",
    "linktarget": "jawiki-latest-linktarget.sql.gz",
    "pagelinks": "jawiki-latest-pagelinks.sql.gz",
    "categorylinks": "jawiki-latest-categorylinks.sql.gz",
    "pages-articles": "jawiki-latest-pages-articles.xml.bz2",
}
# キー → dumpstatus.json のジョブ名。articles は記事の範囲ごとの複数ファイル(名前は
# 日付で変わる)。短い bz2 をつないだ multistream 版なので、途中から並列に読める。
JOBS = {
    "page": "pagetable", "redirect": "redirecttable", "linktarget": "linktargettable",
    "pagelinks": "pagelinkstable", "categorylinks": "categorylinkstable",
    "pages-articles": "articlesdumprecombine", "articles": "articlesmultistreamdump",
}


def _get(url: str, start: int = 0):
    headers = {"User-Agent": DEFAULT_UA}
    if start:
        headers["Range"] = f"bytes={start}-"
    return urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=120)


def find_release(names, date: str | None = None,
                 mirror: str | None = None) -> tuple[str, list[dict]]:
    """(ダンプの日付, 取得するファイル)。date 省略時は、必要な全ファイルが揃った最新の日付。

    mirror は公式のミラー(jawiki/ までの URL)。大きさとハッシュは常に本家の記録で確かめる。
    """
    host = (mirror or DUMP_HOST).rstrip("/") + "/"
    if date:
        dates = [date.replace("-", "")]
    else:
        with _get(DUMP_HOST) as r:
            dates = sorted(set(re.findall(r'href="(\d{8})/"', r.read().decode("utf-8"))),
                           reverse=True)
    for d in dates:
        try:
            with _get(f"{DUMP_HOST}{d}/dumpstatus.json") as r:
                jobs = json.load(r)["jobs"]
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            continue
        need = [jobs.get(JOBS[k]) or {} for k in names]
        if all(j.get("status") == "done" for j in need):
            files = []
            for k, j in zip(names, need):
                files += [{"key": k, "name": f.replace(f"jawiki-{d}-", "jawiki-latest-", 1),
                           "url": f"{host}{d}/{f}", "bytes": v["size"], "sha1": v["sha1"]}
                          for f, v in j["files"].items() if "-index" not in f]
            return d, files
    raise RuntimeError(f"必要なファイルが揃ったダンプが見つかりません(調べた日付: {dates})")


def _sha1(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha1").hexdigest()


def download_file(ent: dict, date: str, dump_dir: str, log=print) -> None:
    """1 ファイルを取得して検証する。途中のファイル名に日付を入れ、別の日付の続きを継ぎ足さない。"""
    dest = os.path.join(dump_dir, ent["name"])
    part = f"{dest}.{date}.part"
    t0 = last = time.time()
    n = first = os.path.getsize(part) if os.path.exists(part) else 0
    if n < ent["bytes"]:
        with _get(ent["url"], n) as r:
            if n and r.status != 206:   # 途中からの取得に応じなかった
                n = first = 0
            with open(part, "ab" if n else "wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
                    n += len(chunk)
                    if time.time() - last > 30:
                        last = time.time()
                        log(f"  {ent['name']}: {n / ent['bytes']:.0%} "
                            f"{(n - first) / (last - t0) / 1e6:.1f}MB/s")
    if os.path.getsize(part) != ent["bytes"] or _sha1(part) != ent["sha1"]:
        os.remove(part)
        raise RuntimeError(f"{ent['name']}: 大きさかハッシュが配布元の記録と一致しません")
    os.replace(part, dest)
    log(f"[done] {ent['name']} {n / 1e6:.0f}MB in {time.time() - t0:.0f}s")


def download_all(names, dump_dir: str, workers: int = 3, date: str | None = None,
                 mirror: str | None = None, log=print) -> str:
    """同じ日付のダンプを並列に取得し、その日付を返す(配布元の上限は同時 3 接続)。

    取得済みで日付も同じファイルは飛ばす。日付の違うファイルが混ざると記事の対応が
    静かに崩れるため、一部のキーだけを別の日付へ替える指定はエラーにする。
    """
    os.makedirs(dump_dir, exist_ok=True)
    path = os.path.join(dump_dir, RECORD)
    rec = read_json(path) or {}
    old = rec.get("files", {})
    date, files = find_release(names, date, mirror)
    if not rec:
        rest = [k for k, f in FILES.items()
                if k not in names and os.path.exists(os.path.join(dump_dir, f))]
        if rest:
            raise RuntimeError(
                f"日付の記録({RECORD})が無いダンプがあり、同じ日付か確かめられません: "
                f"{','.join(rest)}\n  全部を取り直す: --set download.files="
                f"{','.join([*names, *rest])}")
    log(f"ダンプ {date}: {len(files)} ファイル {sum(f['bytes'] for f in files) / 1e9:.2f}GB")
    if rec and rec["date"] != date:
        rest = sorted({f["key"] for f in old.values()} - set(names))
        if rest:
            raise RuntimeError(
                f"取得済みのダンプ({rec['date']})と日付が違います。残るキー: {','.join(rest)}\n"
                f"  同じ日付で足す: --set download.date={rec['date']}\n"
                f"  全部を替える:   --set download.files={','.join([*names, *rest])}")
        for name in old.keys() - {f["name"] for f in files}:   # 範囲の変わった分割ファイル
            if os.path.exists(os.path.join(dump_dir, name)):
                os.remove(os.path.join(dump_dir, name))
        old = {}
    done = dict(old)
    todo = [f for f in files if f["name"] not in old
            or not os.path.exists(os.path.join(dump_dir, f["name"]))]
    lock = threading.Lock()

    def one(ent):
        for left in (2, 1, 0):
            try:
                download_file(ent, date, dump_dir, log)
                break
            except (OSError, RuntimeError) as e:
                if not left:
                    raise
                log(f"[retry] {ent['name']}: {e}")
                time.sleep(5)
        with lock:
            done[ent["name"]] = {k: ent[k] for k in ("key", "bytes", "sha1")}
            write_json(path, {"date": date, "files": done})

    if todo and rec and rec["date"] != date:   # 途中で止まっても、古い日付のまま残さない
        write_json(path, {"date": date, "files": {}})
    with ThreadPoolExecutor(min(workers, 3)) as pool:
        # 大きいものから始めると、最後に 1 本だけ残る時間が短い。
        list(pool.map(one, sorted(todo, key=lambda f: -f["bytes"])))
    return date


def dump_date(dump_dir: str) -> str | None:
    """取得したダンプの日付(YYYY-MM-DD)。台帳が無ければ None。"""
    d = (read_json(os.path.join(dump_dir, RECORD)) or {}).get("date")
    return f"{d[:4]}-{d[4:6]}-{d[6:]}" if d else None


def dump_files(dump_dir: str, key: str) -> list[str]:
    """取得済みファイルのパス。記事の範囲順(名前の p<先頭>p<末尾>)。"""
    if key in FILES:
        path = os.path.join(dump_dir, FILES[key])
        return [path] if os.path.exists(path) else []
    rec = (read_json(os.path.join(dump_dir, RECORD)) or {}).get("files", {})
    names = [n for n, f in rec.items() if f["key"] == key]
    names.sort(key=lambda n: int(re.search(r"-p(\d+)p\d+", n).group(1)))
    return [os.path.join(dump_dir, n) for n in names]


def open_gz_counting(path: str):
    """(これまでに読んだ解凍後バイト数の取得関数, ファイルオブジェクト)を返す。"""
    f = gzip.open(path, "rb")
    return f


def stream_decompressed(path: str, chunk_bytes: int = 1 << 26, skip_to: int = 0):
    """(チャンク後のオフセット, 解凍後バイトのチャンク)を yield する。

    skip_to > 0 のときは、指定の解凍後オフセットまで高速送り(解凍して破棄)
    してから yield を始める。チェックポイント resume に使う。
    """
    off = 0
    with gzip.open(path, "rb") as f:
        if skip_to:
            while off < skip_to:
                want = min(chunk_bytes, skip_to - off)
                data = f.read(want)
                if not data:
                    raise RuntimeError(f"cannot skip to {skip_to}; file ends at {off}")
                off += len(data)
        carry = b""
        while True:
            data = f.read(chunk_bytes)
            if not data:
                if carry:
                    off += len(carry)
                    yield off, carry
                break
            out = carry + data
            off += len(out)
            carry = b""
            yield off, out


def stream_lines(path: str, chunk_bytes: int = 1 << 24):
    """解凍した中身を、行の終わりで区切った塊にして yield する。

    SQL ダンプは 1 行に 1 件以上のレコードが丸ごと入る(値の中の改行は \\n と書かれる)ので、
    塊ごとに解析しても、境目でレコードが欠けない。
    """
    rest = []
    for _, chunk in stream_decompressed(path, chunk_bytes):
        cut = chunk.rfind(b"\n") + 1
        if cut:
            yield b"".join((*rest, chunk[:cut]))
            rest = []
        rest.append(chunk[cut:])
    if any(rest):
        yield b"".join(rest)


def read_ahead(items):
    """次の 1 件を別スレッドで先に作っておく(解凍やファイルの読み込みを、解析と並べて進める)。"""
    it, end = iter(items), object()
    with ThreadPoolExecutor(1) as pool:
        ahead = pool.submit(next, it, end)
        while (x := ahead.result()) is not end:
            ahead = pool.submit(next, it, end)
            yield x


def map_chunks(fn, chunks, jobs: int = 0):
    """fn(chunk) を別プロセスで計算し、元の順に返す。

    先に読むのは並列数 + 2 件まで(ダンプの中身を全部メモリに載せない)。
    1 件しか無ければ、プロセスを作らずにその場で計算する。
    """
    jobs = jobs or max(1, min(8, (os.cpu_count() or 2) - 1))
    it = iter(chunks)
    head = list(itertools.islice(it, 2))
    if len(head) < 2 or jobs == 1:
        yield from map(fn, itertools.chain(head, it))
        return
    with ProcessPoolExecutor(jobs) as pool:
        waiting = deque()
        for chunk in itertools.chain(head, it):
            waiting.append(pool.submit(fn, chunk))
            del chunk
            if len(waiting) >= jobs + 2:
                yield waiting.popleft().result()
        while waiting:
            yield waiting.popleft().result()


def sha256_of(path: str, limit: int | None = None) -> str:
    h = hashlib.sha256()
    n = 0
    with open(path, "rb") as f:
        while True:
            b = f.read(1 << 22)
            if not b:
                break
            h.update(b)
            n += len(b)
            if limit and n >= limit:
                break
    return h.hexdigest()[:16]


def now_iso() -> str:
    """現在時刻の ISO 文字列(秒精度)。meta 系の generated_at 用の
    単一実装(時刻関数の重複定義を防ぐ)。"""
    import datetime
    return datetime.datetime.now().isoformat(timespec="seconds")


def read_json(path, default=None):
    """UTF-8 優先で読み、UTF-8 強制以前に Windows で書き出されたファイルには
    cp932 へフォールバックする。フォールバック時は警告を表示する。"""
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        except UnicodeDecodeError:
            print(f"[warn] {path}: not UTF-8, retrying as cp932 "
                  f"(re-generate this file to fix permanently)")
            with open(path, encoding="cp932") as f:
                return json.load(f)
    return default


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2, default=str)
