#!/usr/bin/env python3
"""Local receiver for design-diff captures.

Serves extract.js to the page under test and writes the captures the page
POSTs back into one run folder. Binds to 127.0.0.1 only.

Usage: python3 -I receiver.py --out <run-dir> [--port 8777]
"""
import argparse
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

SCRIPTS = os.path.dirname(os.path.abspath(__file__))
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$")
MAX_BYTES = 60 * 1024 * 1024


def make_handler(out_dir):
    class Handler(BaseHTTPRequestHandler):
        def cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "content-type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Cache-Control", "no-store")

        def do_OPTIONS(self):
            self.send_response(204)
            self.cors()
            self.end_headers()

        def do_GET(self):
            path = urlparse(self.path).path
            if path != "/extract.js":
                self.send_response(404)
                self.cors()
                self.end_headers()
                return
            with open(os.path.join(SCRIPTS, "extract.js"), "rb") as f:
                body = f.read()
            self.send_response(200)
            self.cors()
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            url = urlparse(self.path)
            name = (parse_qs(url.query).get("name") or [""])[0]
            length = int(self.headers.get("Content-Length") or 0)
            if url.path != "/save" or not NAME_RE.match(name) or length > MAX_BYTES:
                self.send_response(400)
                self.cors()
                self.end_headers()
                return
            body = self.rfile.read(length)
            target = os.path.join(out_dir, name)
            with open(target, "wb") as f:
                f.write(body)
            self.send_response(200)
            self.cors()
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(target.encode())
            print(f"saved {target} ({len(body)} bytes)", flush=True)

        def log_message(self, *args):
            pass

    return Handler


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--port", type=int, default=8777)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(os.path.abspath(args.out)))
    print(f"design-diff receiver on http://127.0.0.1:{args.port} -> {os.path.abspath(args.out)}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
