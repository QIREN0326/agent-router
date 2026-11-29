#!/usr/bin/env python3
"""Agent Router 协作大盘 · Windows 原生窗口壳。

只做两件事：
  1. 选一个本机只读 serve 的大盘地址（默认复用 3931，探测不到就用仓库自带
     web/router-status.mjs 在随机本机端口起一个）；
  2. 用 pywebview 的系统 WebView2 打开 /router-board —— 不启动浏览器。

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


def resolve_target(args: argparse.Namespace):
    """返回 (url, 需要随窗口关闭的子进程, 后端来源说明)。"""
    env_url = os.environ.get("ROUTER_BOARD_URL")
    if args.url or env_url:
        url = board_url(args.url or env_url)
        return url, None, "env/参数指定"

    reused = board_url(f"http://127.0.0.1:{args.probe_port}")
    status = probe(reused)
    log(f"探测已有 serve {reused} → {status}")
    if status == 200:
        return reused, None, "复用已有 serve"

    repo = find_repo(args.repo)
    if repo is None:
        raise RuntimeError(
            f"3931 无 serve，且找不到仓库（需 web/router-status.mjs）。用 --repo 指定。"
        )
    log(f"启动自带只读 serve：{repo}")
    process, url = start_local_serve(repo, args.local_port)
    status = probe(url)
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
        window = webview.create_window(
            f"Agent Router · 协作大盘 [{host}:{port}]",
            url,
            width=1440,
            height=900,
            min_size=(960, 640),
        )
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
