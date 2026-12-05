#!/usr/bin/env python3
"""Serve the HTML client on loopback. Only regular files under frontend/ are public."""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit
import sys

ROOT = Path(__file__).resolve().parents[1] / "frontend"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5830


class Frontend(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def send_head(self):
        if self.headers.get("Host") not in {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}:
            return self.send_error(403)
        route = unquote(urlsplit(self.path).path)
        file = (ROOT / route.lstrip("/")).resolve()
        if file == ROOT:
            file = ROOT / "index.html"
        if ROOT not in file.parents or not file.is_file() or any(
            part.startswith(".") for part in file.relative_to(ROOT).parts
        ):
            return self.send_error(404)
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def log_message(self, fmt, *args):
        # Request paths can contain device identifiers. Keep access logs off.
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Frontend).serve_forever()
