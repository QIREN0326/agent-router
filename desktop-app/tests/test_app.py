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


class FirstScreenTest(unittest.TestCase):
    """AC-1：首屏只认"真·三栏流图"，HTTP 200 不算数。"""

    def test_board_page_detection_requires_three_column_markers(self):
        board = '<div id="rb-cards"></div><div id="rb-main"></div><div id="rb-tracks"></div>'
        self.assertTrue(app.is_board_page(board))
        self.assertFalse(app.is_board_page('<table>运营台</table>'))
        self.assertFalse(app.is_board_page('<div id="rb-cards"></div>'))

    def test_probe_board_rejects_200_that_is_not_the_board(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = b"<html><table>ops</table></html>"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}/router-board"
            self.assertEqual(app.probe(url), 200, "裸探测只认状态码")
            self.assertIsNone(app.probe_board(url), "200 但不是大盘 ⇒ 不可当首屏复用")
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)


class SecondaryNavTest(unittest.TestCase):
    """AC-2：次级入口只开新窗口，且不得把壳当开放重定向跳板。"""

    def test_secondary_url_is_same_origin_and_whitelisted(self):
        board = "http://127.0.0.1:3931/router-board"
        self.assertEqual(app.secondary_url(board, "/"), "http://127.0.0.1:3931/")
        self.assertEqual(app.secondary_url(board, "/flow"), "http://127.0.0.1:3931/flow")
        self.assertEqual(app.secondary_url(board, "/router-ops"), "http://127.0.0.1:3931/router-ops")

    def test_secondary_url_rejects_paths_outside_the_allowlist(self):
        board = "http://127.0.0.1:3931/router-board"
        for bad in ("https://evil.example/", "//evil.example/", "/router-board/../secret", "", "/api/ops"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                app.secondary_url(board, bad)

    def test_shell_api_refuses_unknown_path(self):
        api = app.ShellApi("http://127.0.0.1:3931/router-board")
        result = api.open_secondary("https://evil.example/")
        self.assertFalse(result["ok"])

    def test_main_view_guard_recognises_board_paths_only(self):
        board = "http://127.0.0.1:3931/router-board"
        self.assertTrue(app.is_board_view("http://127.0.0.1:3931/router-board", board))
        self.assertTrue(app.is_board_view("http://127.0.0.1:3931/router-board?x=1", board))
        self.assertFalse(app.is_board_view("http://127.0.0.1:3931/", board))
        self.assertFalse(app.is_board_view("http://127.0.0.1:3931/router-ops", board))
        self.assertFalse(app.is_board_view(None, board))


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
                # 只在 board 路径上返回"真·三栏流图"：壳只认真大盘（AC-1）
                if self.path == app.BOARD_PATH:
                    body = ('<!doctype html><title>board</title>'
                            '<div id="rb-cards"></div><div id="rb-main"></div>'
                            '<div id="rb-tracks"></div>').encode("utf-8")
                    code = 200
                else:
                    body = b"not found"
                    code = 404
                self.send_response(code)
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
