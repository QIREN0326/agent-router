#!/usr/bin/env python3
"""Agent Router 协作大盘 · Windows 原生窗口壳。

只做两件事：
  1. 选一个本机只读 serve 的大盘地址（默认复用 3931，探测不到就用仓库自带
     web/router-status.mjs 在随机本机端口起一个）；
  2. 用 pywebview 的系统 WebView2 打开 /router-board —— 不启动浏览器。

壳的两条硬纪律（AC-1 / AC-2）：
  · 首屏纪律：只认"真·大盘"——复用已有 serve 前先校验页面确实是三栏流图，
    不是大盘（哪怕 HTTP 200）就改用自带 serve；主视图一旦离开 /router-board
    就被立刻拉回，绝不出现"先到 / 再 302 到运营台"的闪跳。
  · 不劫持纪律：演示/拓扑这类次级入口只开新窗口（壳内次级窗口，标题带
    "次级视图"标识），主视图原地不动、数据不丢。

不写任何接口、不改配置、不读凭据。所有后端都是仓库里已有的只读 serve。
"""

from __future__ import annotations

import argparse
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BOARD_PATH = "/router-board"
DEFAULT_PROBE_PORT = 3931
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
READY_PREFIX = "READY "

# 三栏流图的硬标记：首屏必须命中这三条，否则"200 也不算大盘"（AC-1）。
BOARD_MARKERS = ('id="rb-cards"', 'id="rb-main"', 'id="rb-tracks"')

# AC-2 路线 A：次级入口（演示/拓扑/运营台…）只在新窗口打开，壳主视图原地不动。
# 白名单只认同源相对路径，避免把壳当开放重定向的跳板。
SECONDARY_PATHS = {
    "/": "演示",
    "/flow": "协作拓扑",
    "/router-ops": "运营台",
    "/router-delivery": "交付台",
    "/router-portal": "门户",
    "/settings": "设置",
}


def _force_utf8_stdio() -> None:
    """Windows 控制台默认 cp1252，中文日志直接 print 必炸，先换成 utf-8。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
        except Exception:
            pass


_force_utf8_stdio()


def log(message: str) -> None:
    line = f"[router-desktop] {message}"
    try:
        print(line, file=sys.stderr, flush=True)
    except Exception:
        try:
            sys.stderr.buffer.write((line + "\n").encode("utf-8", "backslashreplace"))
            sys.stderr.flush()
        except Exception:
            pass
    log_file = os.environ.get("ROUTER_DESKTOP_LOG")
    if log_file:
        try:
            with open(log_file, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except OSError:
            pass


def board_url(base: str) -> str:
    """把 base 规范成 http://127.0.0.1:<port>/router-board，且只允许本机。"""
    parts = urllib.parse.urlsplit(base.strip())
    if parts.scheme != "http" or parts.hostname not in LOOPBACK:
        raise ValueError(f"只接受本机 http 地址，收到：{base!r}")
    if "@" in parts.netloc:
        raise ValueError("大盘地址不允许带用户名/口令")
    port = parts.port or 80
    if parts.path.rstrip("/") not in ("", BOARD_PATH):
        raise ValueError(f"只接受根地址或 {BOARD_PATH}，收到：{base!r}")
    return f"http://{parts.hostname}:{port}{BOARD_PATH}"


def probe(url: str, timeout: float = 1.5) -> int | None:
    """GET 一次；返回 HTTP 状态码，连接失败返回 None。"""
    request = urllib.request.Request(url, headers={"Accept": "text/html"}, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code
    except (OSError, ValueError):
        return None


def fetch_body(url: str, timeout: float = 3.0) -> tuple[int, str] | None:
    """GET 一次并取回正文；返回 (状态码, 正文)，连接失败返回 None。"""
    request = urllib.request.Request(url, headers={"Accept": "text/html"}, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        try:
            body = error.read().decode("utf-8", errors="replace")
        except Exception:
            body = ""
        return error.code, body
    except (OSError, ValueError):
        return None


def is_board_page(body: str) -> bool:
    """正文是不是真·三栏流图（命中三栏 + 泳道硬标记）。"""
    return all(marker in body for marker in BOARD_MARKERS)


def probe_board(url: str, timeout: float = 3.0) -> int | None:
    """探测"真·大盘"：状态码 200 且正文命中三栏标记才算数。

    AC-1：HTTP 200 ≠ 第一屏对。返回 None 表示"这个 serve 不能当大盘用"，
    调用方应改用自带 serve —— 宁可开自己的，也不开一个运营台给用户当首屏。
    """
    result = fetch_body(url, timeout=timeout)
    if result is None:
        return None
    status, body = result
    if status != 200:
        return status
    return 200 if is_board_page(body) else None


def origin_of(url: str) -> str:
    """取 scheme://host:port（不带路径）。"""
    parts = urllib.parse.urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def secondary_url(board: str, path: str) -> str:
    """次级视图路径 → 同源绝对地址；只接受白名单路径，其余一律拒绝。"""
    if path not in SECONDARY_PATHS:
        raise ValueError(f"次级视图路径不在白名单：{path!r}")
    return origin_of(board) + path


def is_board_view(current: str | None, board: str) -> bool:
    """当前主视图地址是否仍是大盘（只看 path，忽略 query / hash）。"""
    if not current:
        return False
    return urllib.parse.urlsplit(current).path.rstrip("/") == BOARD_PATH


def find_repo(explicit: str | None = None) -> Path | None:
    """从参数、env、源码位置或 exe 位置向上找仓库根（含 web/router-status.mjs）。"""
    candidates: list[Path] = []
    for value in (explicit, os.environ.get("ROUTER_REPO")):
        if value:
            candidates.append(Path(value))
    candidates.append(Path(__file__).resolve().parent.parent)
    exe_dir = Path(sys.executable).resolve().parent
    candidates.append(exe_dir)
    node = exe_dir
    for _ in range(4):
        node = node.parent
        candidates.append(node)
    candidates.append(Path.cwd())

    for candidate in candidates:
        root = candidate.resolve()
        if (root / "web" / "router-status.mjs").is_file() and (
            root / "web" / "public" / "router-board.html"
        ).is_file():
            return root
    return None


def node_executable() -> str | None:
    return shutil.which("node") or shutil.which("node.exe")


def start_local_serve(repo: Path, port: int = 0, timeout: float = 15.0):
    """启动仓库自带的只读状态服务；从 stdout 的 READY <port> 行读实际端口。"""
    node = node_executable()
    if not node:
        raise RuntimeError("自带 serve 需要 node（PATH 上找不到 node.exe）")
    launcher = repo / "desktop-app" / "serve-local.mjs"
    if not launcher.is_file():
        raise RuntimeError(f"找不到本地 serve 启动器：{launcher}")

    process = subprocess.Popen(
        [node, str(launcher)],
        cwd=str(repo),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    lines: queue.Queue[str | None] = queue.Queue()

    def drain() -> None:
        assert process.stdout is not None
        for line in process.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    threading.Thread(target=drain, daemon=True).start()

    deadline = time.monotonic() + timeout
    captured: list[str] = []
    while time.monotonic() < deadline:
        try:
            line = lines.get(timeout=max(0.1, deadline - time.monotonic()))
        except queue.Empty:
            continue
        if line is None:
            break
        captured.append(line)
        if line.startswith(READY_PREFIX):
            try:
                actual = int(line[len(READY_PREFIX) :].strip())
            except ValueError:
                continue
            if 1 <= actual <= 65535:
                return process, board_url(f"http://127.0.0.1:{actual}")
    stop_process(process)
    raise RuntimeError("本地 serve 未就绪：" + " | ".join(captured[-5:]))


def stop_process(process: subprocess.Popen | None) -> None:
    if process is None:
        return
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
    for stream in (process.stdout, process.stderr):
        if stream is not None:
            stream.close()


def secondary_geometry(main_window) -> tuple[int, int, int, int]:
    """次级窗口摆位：贴着主窗口右侧偏移，让主视图（左栏+中栏）在屏上仍然可见。"""
    try:
        mx, my = int(main_window.x), int(main_window.y)
        mw, mh = int(main_window.width), int(main_window.height)
    except Exception:
        mx, my, mw, mh = 0, 0, 1440, 900
    width = max(720, min(1100, mw - 480))
    height = max(480, min(780, mh - 120))
    x = mx + min(480, mw - width)
    y = my + 60
    return x, y, width, height


class ShellApi:
    """暴露给页面 JS 的壳能力（pywebview js_api）。

    只做一件事：把"演示 / 拓扑"这类次级入口开成**新窗口**（AC-2 路线 A）。
    次级窗口标题带"次级视图"标识，用户事先知情；主视图永远不因次级入口而离开大盘。
    """

    def __init__(self, board: str, main_window=None):
        self.board = board
        self.main_window = main_window

    def open_secondary(self, path: str) -> dict:
        """在**新窗口**打开次级视图；主视图原地不动。返回 {ok, url?, error?}。"""
        try:
            url = secondary_url(self.board, path)
        except ValueError as error:
            log(f"拒绝次级视图：{error}")
            return {"ok": False, "error": str(error)}
        try:
            import webview

            label = SECONDARY_PATHS[path]
            title = f"Agent Router · 次级视图（{label}）· 大盘主窗口保留"
            if self.main_window is not None:
                x, y, width, height = secondary_geometry(self.main_window)
            else:
                x, y, width, height = 480, 60, 1100, 780
            webview.create_window(
                title,
                url,
                width=width,
                height=height,
                x=x,
                y=y,
                min_size=(720, 480),
            )
            log(f"次级视图已开新窗口：{url}（主视图留在 {self.board}）")
            return {"ok": True, "url": url}
        except Exception as error:  # 开窗失败就让页面退回浏览器新标签
            log(f"次级视图开窗失败：{error}")
            return {"ok": False, "error": str(error)}


def install_main_view_guard(window, board: str) -> None:
    """主视图护栏：主视图一旦离开 /router-board，立刻拉回大盘。

    AC-1 要求冷启动与刷新后第一屏都是大盘；AC-2 要求次级入口不得劫持主视图。
    这里做的是壳侧兜底：即使页面上出现了指向 `/` 的跳转（`/` 对浏览器 Accept 会 302 到
    /router-ops），主视图也会被拉回 /router-board，不会出现"先到运营台再跳"的闪跳。
    """

    restored: dict[str, str | None] = {"url": None}

    def _on_loaded() -> None:
        try:
            current = window.get_current_url()
        except Exception as error:
            log(f"读主视图地址失败（不动作）：{error}")
            return
        if is_board_view(current, board):
            return
        if restored["url"] == current:
            # 同一地址已经拉回过一次，不再反复重定向（防抖）
            return
        restored["url"] = current
        log(f"主视图离开大盘（{current}）→ 拉回 {board}")
        try:
            window.load_url(board)
        except Exception as error:
            log(f"拉回大盘失败：{error}")

    window.events.loaded += _on_loaded


def resolve_target(args: argparse.Namespace):
    """返回 (url, 需要随窗口关闭的子进程, 后端来源说明)。"""
    explicit = args.url or os.environ.get("ROUTER_BOARD_URL")
    if explicit:
        url = board_url(explicit)
        if probe_board(url) == 200:
            return url, None, "env/参数指定"
        # AC-1：指定地址不是真·大盘时也不拿它当首屏——改用自带 serve，
        # 宁可换一个后端，也不把运营台当第一屏交给用户。
        log(f"指定地址不是大盘（{url}）→ 改用自带 serve（AC-1 首屏纪律）")

    reused = board_url(f"http://127.0.0.1:{args.probe_port}")
    # AC-1：只认"真·大盘"——200 但页面不是三栏流图（老构建/错内容）一律不复用，
    # 宁可起自带 serve，也不把一个运营台当首屏交给用户。
    status = probe_board(reused)
    log(f"探测已有 serve {reused} → {status if status is not None else '不是大盘'}")
    if status == 200:
        return reused, None, "复用已有 serve"

    repo = find_repo(args.repo)
    if repo is None:
        raise RuntimeError(
            f"3931 无 serve，且找不到仓库（需 web/router-status.mjs）。用 --repo 指定。"
        )
    log(f"启动自带只读 serve：{repo}")
    process, url = start_local_serve(repo, args.local_port)
    status = probe_board(url)
    if status != 200:
        stop_process(process)
        raise RuntimeError(f"自带 serve 的大盘返回 {status}（期望 200）：{url}")
    return url, process, "自带只读 serve"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Agent Router 协作大盘（原生窗口）")
    parser.add_argument("--url", help="直接指定本机 serve 根地址，如 http://127.0.0.1:3931")
    parser.add_argument("--repo", help="仓库根目录（自带 serve 模式）")
    parser.add_argument("--probe-port", type=int, default=DEFAULT_PROBE_PORT, help="复用的本机端口（默认 3931）")
    parser.add_argument("--local-port", type=int, default=0, help="自带 serve 端口，0=随机（默认）")
    parser.add_argument("--print-url", action="store_true", help="只解析并打印大盘地址，不弹窗")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    # 版本单源（轨 C 纪律）：head 口径与 router exe /health.head 一致——env ROUTER_EXE_HEAD 优先，
    # 否则读仓库根 VERSION 文件；都取不到则如实记 unknown（不硬编码、不另立版本源）。
    head = os.environ.get("ROUTER_EXE_HEAD", "").strip()
    if not head:
        repo_for_head = find_repo(args.repo)
        try:
            head = (repo_for_head / "VERSION").read_text(encoding="utf-8").strip() if repo_for_head else ""
        except OSError:
            head = ""
    log(f"head={head or 'unknown'}（来源：{'env:ROUTER_EXE_HEAD' if os.environ.get('ROUTER_EXE_HEAD', '').strip() else 'file:VERSION'}）")
    url, serve_process, source = resolve_target(args)
    log(f"大盘地址 {url}（来源：{source}）")
    try:
        if args.print_url:
            print(url)
            return 0
        log("导入 pywebview…")
        try:
            import webview
        except ImportError as error:
            raise RuntimeError("缺少 pywebview，请用 build.py 构建的 exe 或在 venv 中运行") from error
        host = urllib.parse.urlsplit(url).hostname or "127.0.0.1"
        port = urllib.parse.urlsplit(url).port or 80
        # AC-2 兜底：target="_blank" 的次级链接交给系统浏览器/新标签，绝不在主窗口里导航。
        # （pywebview 默认就是 True，这里显式写死并记日志，避免有人改回去后主视图被劫持。）
        webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
        log("次级链接策略：新窗口/新标签打开（OPEN_EXTERNAL_LINKS_IN_BROWSER=True），主视图不导航")
        # 验收钩子：指定本机端口后 WebView2 暴露 CDP（只读），供首屏截图/点击取证。
        debug_port = os.environ.get("ROUTER_DESKTOP_DEBUG_PORT", "").strip()
        if debug_port:
            webview.settings["REMOTE_DEBUGGING_PORT"] = int(debug_port)
            log(f"CDP 验收钩子已开：127.0.0.1:{debug_port}")
        api = ShellApi(url)
        window = webview.create_window(
            f"Agent Router · 协作大盘 [{host}:{port}]",
            url,
            js_api=api,
            width=1440,
            height=900,
            min_size=(960, 640),
        )
        api.main_window = window
        install_main_view_guard(window, url)
        log(f"主视图护栏已装：离开 {url} 立即拉回（AC-1 首屏纪律）")
        log("窗口已创建，进入消息循环")
        webview.start()
        log("窗口已关闭")
        return 0
    finally:
        stop_process(serve_process)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        log(f"启动失败：{error}")
        raise SystemExit(2)
