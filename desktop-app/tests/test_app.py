"""桌面壳纯逻辑单测：不弹窗、不起 3931、不读配置。"""

import argparse
import http.server
import os
import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app  # noqa: E402


class BoardUrlTest(unittest.TestCase):
    def test_normalizes_root_and_board_path(self):
        self.assertEqual(app.board_url("http://127.0.0.1:3931"), "http://127.0.0.1:3931/router-board")
        self.assertEqual(
            app.board_url("http://127.0.0.1:61234/router-board/"),
            "http://127.0.0.1:61234/router-board",
        )

    def test_rejects_remote_and_credentials(self):
        for bad in ("https://example.com", "http://192.168.1.9:3931", "http://u:p@127.0.0.1:3931", "file:///tmp/x"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                app.board_url(bad)


class ResolveTest(unittest.TestCase):
    def setUp(self):
        self._saved_url = os.environ.pop("ROUTER_BOARD_URL", None)

    def tearDown(self):
        if self._saved_url is not None:
            os.environ["ROUTER_BOARD_URL"] = self._saved_url

    @classmethod
    def setUpClass(cls):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = b"<!doctype html><title>board</title>"
                self.send_response(200 if self.path == app.BOARD_PATH else 404)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        cls.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=3)

    def test_explicit_url_wins_and_no_child_process(self):
        base = f"http://127.0.0.1:{self.port}"
        url, process, source = app.resolve_target(argparse.Namespace(
            url=base, repo=None, probe_port=1, local_port=0, print_url=False
        ))
        self.assertEqual(url, f"{base}{app.BOARD_PATH}")
        self.assertIsNone(process)
        self.assertEqual(source, "env/参数指定")

    def test_probe_reuses_existing_serve(self):
        url, process, source = app.resolve_target(argparse.Namespace(
            url=None, repo=None, probe_port=self.port, local_port=0, print_url=False
        ))
        self.assertEqual(url, f"http://127.0.0.1:{self.port}{app.BOARD_PATH}")
        self.assertIsNone(process)
        self.assertEqual(source, "复用已有 serve")

    def test_probe_failure_does_not_silently_fallback_to_3931(self):
        self.assertIsNone(app.probe("http://127.0.0.1:1/router-board", timeout=0.2))

    def test_find_repo_uses_explicit_path(self):
        root = Path(__file__).resolve().parents[2]
        self.assertEqual(app.find_repo(str(root)), root.resolve())

    def test_spawns_own_serve_when_probe_fails(self):
        root = Path(__file__).resolve().parents[2]
        url, process, source = app.resolve_target(argparse.Namespace(
            url=None, repo=str(root), probe_port=1, local_port=0, print_url=False
        ))
        try:
            self.assertEqual(source, "自带只读 serve")
            self.assertIsNotNone(process)
            self.assertTrue(url.startswith("http://127.0.0.1:"))
            self.assertTrue(url.endswith(app.BOARD_PATH))
            self.assertEqual(app.probe(url), 200)
        finally:
            app.stop_process(process)


if __name__ == "__main__":
    unittest.main()
