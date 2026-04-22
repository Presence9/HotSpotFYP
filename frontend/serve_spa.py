#!/usr/bin/env python3
"""
HotSpot dev server: serve real files when present; otherwise serve index.html
so /dashboard, /help, etc. work on refresh and direct URLs.

Usage (from repo): cd frontend && python serve_spa.py 8000
"""
from http.server import HTTPServer, SimpleHTTPRequestHandler
import os
import sys
import urllib.parse


class SPARequestHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        url_path = urllib.parse.unquote(parsed.path)
        if url_path not in ("", "/"):
            fs_path = self.translate_path(url_path)
            if not os.path.isfile(fs_path):
                self.path = "/index.html"
        return SimpleHTTPRequestHandler.do_GET(self)

    def do_HEAD(self):
        parsed = urllib.parse.urlparse(self.path)
        url_path = urllib.parse.unquote(parsed.path)
        if url_path not in ("", "/"):
            fs_path = self.translate_path(url_path)
            if not os.path.isfile(fs_path):
                self.path = "/index.html"
        return SimpleHTTPRequestHandler.do_HEAD(self)

    def log_message(self, format, *args):
        # Quieter logs; uncomment to debug
        super().log_message(format, *args)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    server = HTTPServer(("0.0.0.0", port), SPARequestHandler)
    print("HotSpot SPA dev server (deep links OK)")
    print(f"  http://localhost:{port}/")
    print("  Use this instead of: python -m http.server")
    print("Press Ctrl+C to stop.\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
