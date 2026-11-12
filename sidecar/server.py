"""前文記憶的 HTTP 服務（給 dreambird 的檢查流程用）。

啟動：
    BGE_MODEL_DIR=<bge-m3-ko 的資料夾> python server.py [--port 3320] [--cache <快取資料夾>]

端點：
    GET  /health
    PUT  /novels/<id>/paragraphs   {"paragraphs": [{"key": "c1#3", "order": [0, 3], "source": "..."}]}
    POST /novels/<id>/lookup       {"sources": ["..."], "before": [0, 12], "excludeWords": ["..."], "top": 3}

只綁本機，沒有認證。模型一次只算一個請求。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memory import Memory  # noqa: E402


class BadRequest(Exception):
    pass


def handle(memory: Memory, method: str, path: str, body: dict) -> tuple[int, dict]:
    """路由（跟 HTTP 分開，方便測試）。"""
    parts = [unquote(p) for p in path.strip("/").split("/")]
    if method == "GET" and parts == ["health"]:
        return 200, {"status": "ok"}
    if len(parts) == 3 and parts[0] == "novels" and parts[1]:
        novel = memory.novel(parts[1])
        if method == "PUT" and parts[2] == "paragraphs":
            items = body.get("paragraphs")
            if not isinstance(items, list):
                raise BadRequest("paragraphs 必須是陣列")
            for item in items:
                if not isinstance(item, dict) or not isinstance(item.get("key"), str) or not isinstance(item.get("source"), str):
                    raise BadRequest("每個段落要有 key、source")
                order = item.get("order")
                if not (isinstance(order, list) and len(order) == 2 and all(isinstance(n, int) for n in order)):
                    raise BadRequest("order 必須是 [章, 段] 兩個整數")
            return 200, novel.remember(items)
        if method == "POST" and parts[2] == "lookup":
            sources, before = body.get("sources"), body.get("before")
            exclude, top = body.get("excludeWords", []), body.get("top", 3)
            if not isinstance(sources, list) or not all(isinstance(s, str) for s in sources):
                raise BadRequest("sources 必須是字串陣列")
            if not (isinstance(before, list) and len(before) == 2 and all(isinstance(n, int) for n in before)):
                raise BadRequest("before 必須是 [章, 段] 兩個整數")
            if not isinstance(exclude, list) or not all(isinstance(w, str) for w in exclude):
                raise BadRequest("excludeWords 必須是字串陣列")
            if not isinstance(top, int) or top < 1:
                raise BadRequest("top 必須是正整數")
            return 200, {"results": novel.lookup(sources, (before[0], before[1]), exclude, top)}
    return 404, {"error": "not found"}


def make_handler(memory: Memory):
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def _respond(self, status: int, payload: dict) -> None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf8")
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _run(self, method: str) -> None:
            try:
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf8")) if length else {}
                if not isinstance(body, dict):
                    raise BadRequest("請求本體必須是 JSON 物件")
                with lock:
                    status, payload = handle(memory, method, self.path, body)
            except (BadRequest, json.JSONDecodeError, UnicodeDecodeError) as error:
                status, payload = 400, {"error": str(error)}
            except Exception as error:  # 模型或檔案出錯
                status, payload = 500, {"error": f"{type(error).__name__}: {error}"}
            self._respond(status, payload)

        def do_GET(self):  # noqa: N802
            self._run("GET")

        def do_PUT(self):  # noqa: N802
            self._run("PUT")

        def do_POST(self):  # noqa: N802
            self._run("POST")

        def log_message(self, fmt, *args):  # 預設會把每個請求印到 stderr，改成精簡的一行
            print(f"{self.command} {self.path} → {args[1] if len(args) > 1 else ''}", flush=True)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "3320")))
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--cache", default=os.environ.get("WORD_MEMORY_CACHE", os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache")))
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()

    from features import Featurizer

    print("載入模型…", flush=True)
    memory = Memory(Featurizer(threads=args.threads), args.cache)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(memory))
    print(f"前文記憶服務：http://{args.host}:{args.port}（快取：{args.cache}）", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
