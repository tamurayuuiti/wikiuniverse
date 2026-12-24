# wu/atlas/serve.py — アトラスのローカル配信サーバ
#
# 責務:
# - ビューア(viewer/dist)、公開ファイル(universe.json / stars.bin)、
#   問い合わせ API(/api/*)を 1 つのポートで配信する。
#
# 注意:
# - 個人のマシンで使うためのサーバ。既定は 127.0.0.1 だけで待ち受ける。
# - 配るのは PUBLIC の 2 ファイルと viewer/dist の中だけ(索引は配らない)。
# - 標準ライブラリだけで動かす(依存を増やさない)。
# - --site は data/site/ をファイルとして配るだけの確認用(API は無い)。公開先と
#   同じ条件になるよう、部分取得(Range)に応える。

from __future__ import annotations

import json
import mimetypes
import os
import re
import shutil
import sys
from functools import lru_cache
from http.server import (BaseHTTPRequestHandler, SimpleHTTPRequestHandler,
                         ThreadingHTTPServer)
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from ..paths import Dirs
from .query import Atlas

DIST = Path(__file__).resolve().parents[2] / "viewer" / "dist"
PUBLIC = {"universe.json": "application/json; charset=utf-8",
          "stars.bin": "application/octet-stream"}
mimetypes.add_type("text/javascript", ".js")


class BadRequest(ValueError):
    pass


def make_api(atlas: Atlas):
    """パス → 応答オブジェクト。該当なしは KeyError、入力不正は BadRequest。"""
    article = lru_cache(512)(atlas.article)
    routes = lru_cache(256)(atlas.routes)

    def number(q, key, default=None):
        v = q.get(key, default)
        if v is None:
            raise BadRequest(f"{key} が必要です")
        try:
            return int(v)
        except ValueError:
            raise BadRequest(f"{key} は整数で指定してください") from None

    def api(path: str, q: dict):
        if path == "search":
            return atlas.search(q.get("q", ""), max(1, min(number(q, "limit", 12), 50)))
        if path == "article":
            return article(number(q, "id"))
        if path == "brief":
            return atlas.brief(atlas.check(number(q, "id")))
        if path == "lookup":
            i = atlas.alias(q.get("title", ""))
            if i is None:
                raise KeyError("その名前の記事はありません")
            return atlas.brief(i)
        if path == "titles":
            return atlas.titles(number(q, "galaxy"))
        if path == "routes":
            a, b = number(q, "from"), number(q, "to")
            if a == b:
                raise BadRequest("出発地と目的地が同じです")
            r = routes(a, b)
            if not r:
                raise KeyError("リンクをたどって行ける道がありません")
            return r
        if path == "picks":
            return atlas.picks(max(1, min(number(q, "n", 6), 24)),
                               known=q.get("known") == "1")
        raise KeyError(f"未知の API: {path}")
    return api


def make_handler(root: Path, api):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _json(self, code: int, obj) -> None:
            body = json.dumps(obj, ensure_ascii=False,
                              separators=(",", ":")).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _file(self, path: Path, ctype: str, cache: str) -> None:
            with open(path, "rb") as f:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(path.stat().st_size))
                self.send_header("Cache-Control", cache)
                self.end_headers()
                shutil.copyfileobj(f, self.wfile, 1 << 20)

        def do_GET(self) -> None:  # noqa: N802  (http.server の規約名)
            u = urlsplit(self.path)
            path = unquote(u.path)
            try:
                if path.startswith("/api/"):
                    q = {k: v[-1] for k, v in parse_qs(u.query).items()}
                    self._json(200, api(path[5:], q))
                elif path.startswith("/atlas/"):
                    name = path[7:]
                    if name not in PUBLIC:
                        raise KeyError(path)
                    self._file(root / name, PUBLIC[name], "no-cache")
                else:
                    self._app(path)
            except BadRequest as e:
                self._json(400, {"error": str(e)})
            except (KeyError, FileNotFoundError) as e:
                self._json(404, {"error": str(e.args[0]) if e.args else "not found"})
            except (BrokenPipeError, ConnectionError):
                pass   # 画面遷移でブラウザが読み捨てた
            except Exception as e:  # noqa: BLE001  1 件の失敗でサーバを止めない
                print(f"[serve] {self.path}: {type(e).__name__}: {e}",
                      file=sys.stderr, flush=True)
                self._json(500, {"error": "サーバ内部のエラー"})

        def _app(self, path: str) -> None:
            if not (DIST / "index.html").exists():
                raise FileNotFoundError(
                    "ビューアが未ビルドです(viewer/ で npm install と npm run build)")
            f = (DIST / path.lstrip("/")).resolve()
            if not f.is_relative_to(DIST.resolve()) or not f.is_file():
                if Path(path).suffix:
                    raise FileNotFoundError(path)
                f = DIST / "index.html"
            hashed = "/assets/" in path
            self._file(f, mimetypes.guess_type(f.name)[0] or "application/octet-stream",
                       "public, max-age=31536000, immutable" if hashed else "no-cache")

        def log_message(self, *_a) -> None:
            pass
    return Handler


class Server(ThreadingHTTPServer):
    # Windows では、再利用を許すと同じポートに何重にも起動でき、古い版が応答し続ける。
    allow_reuse_address = os.name != "nt"


def make_server(base, host: str, port: int) -> ThreadingHTTPServer:
    root = Dirs(base).atlas
    return Server((host, port), make_handler(root, make_api(Atlas(root))))


def make_site_handler(site: Path):
    """静的サイトの配信。ファイルの一部だけの要求(Range: bytes=a-b)に応える。"""
    class Handler(SimpleHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def __init__(self, *args, **kw):
            super().__init__(*args, directory=str(site), **kw)

        def do_GET(self) -> None:  # noqa: N802
            m = re.fullmatch(r"bytes=(\d+)-(\d+)", self.headers.get("Range", ""))
            path = Path(self.translate_path(self.path))
            if not m or not path.is_file():
                try:
                    super().do_GET()
                except (BrokenPipeError, ConnectionError):
                    pass
                return
            size = path.stat().st_size
            a, b = int(m[1]), min(int(m[2]), size - 1)
            if a > b:
                self.send_error(416)
                return
            with open(path, "rb") as f:
                f.seek(a)
                body = f.read(b - a + 1)
            self.send_response(206)
            self.send_header("Content-Type", self.guess_type(str(path)))
            self.send_header("Content-Range", f"bytes {a}-{b}/{size}")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionError):
                pass

        def log_message(self, *_a) -> None:
            pass
    return Handler


def make_site_server(base, host: str, port: int) -> ThreadingHTTPServer:
    site = Dirs(base).site
    if not (site / "site.json").exists():
        raise FileNotFoundError(f"{site} がありません(python -m wu run site で生成)")
    return Server((host, port), make_site_handler(site))


def main_site(a) -> None:
    main(a, make_site_server)


def main(a, make=make_server) -> None:
    try:
        srv = make(a.base, a.host, a.port)
    except FileNotFoundError as e:
        sys.exit(f"[serve] {e}")
    except OSError as e:
        sys.exit(f"[serve] ポート {a.port} を使えません。起動済みのサーバを止めるか、"
                 f"--port で変えてください({e})")
    print(f"[serve] http://{a.host}:{a.port}/  (Ctrl+C で終了)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
