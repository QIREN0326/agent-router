#!/usr/bin/env python3
"""本机实测：拉起 exe → 验原生窗口/内嵌大盘/200/不碰 3931 → 关窗退出。

用法：python desktop-app/smoke.py --exe desktop-app/dist/router-board-desktop.exe
只关闭本脚本自己启动的窗口与临时 serve，绝不结束 3931 的常驻进程。
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from ctypes import wintypes
from pathlib import Path

WND_ENUM = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
WM_CLOSE = 0x0010
TITLE_TOKEN = "协作大盘"
EXE_NAME = "router-board-desktop.exe"


def listener_pid(port: int = 3931) -> str | None:
    output = subprocess.run(["netstat", "-ano"], capture_output=True, text=True, errors="replace").stdout
    for line in output.splitlines():
        if f"127.0.0.1:{port}" in line and "LISTENING" in line:
            parts = line.split()
            if parts and parts[-1].isdigit():
                return parts[-1]
    return None


def http_status(url: str) -> int | None:
    try:
        with urllib.request.urlopen(url, timeout=3) as response:
            return response.status
    except Exception:
        return None


def windows_with(token: str) -> list[tuple[int, int, str]]:
    found: list[tuple[int, int, str]] = []

    def callback(hwnd, _):
        if not ctypes.windll.user32.IsWindowVisible(hwnd):
            return True
        length = ctypes.windll.user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buffer = ctypes.create_unicode_buffer(length + 1)
        ctypes.windll.user32.GetWindowTextW(hwnd, buffer, length + 1)
        if token in buffer.value:
            pid = wintypes.DWORD()
            ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            found.append((hwnd, pid.value, buffer.value))
        return True

    ctypes.windll.user32.EnumWindows(WND_ENUM(callback), 0)
    return found


def classes_of_children(hwnd: int) -> list[str]:
    found: list[str] = []

    def callback(child, _):
        buffer = ctypes.create_unicode_buffer(256)
        ctypes.windll.user32.GetClassNameW(child, buffer, 256)
        found.append(buffer.value)
        return True

    ctypes.windll.user32.EnumChildWindows(hwnd, WND_ENUM(callback), 0)
    return found


def image_name(pid: int) -> str:
    result = subprocess.run(
        ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
        capture_output=True, text=True, errors="replace",
    )
    first = result.stdout.strip().splitlines()[0] if result.stdout.strip() else ""
    return first.split('","')[0].lstrip('"') if first else ""


def start_serve(repo: Path) -> tuple[subprocess.Popen, str]:
    node = shutil.which("node") or shutil.which("node.exe")
    if not node:
        raise RuntimeError("PATH 上找不到 node")
    process = subprocess.Popen(
        [node, str(repo / "desktop-app" / "serve-local.mjs")],
        cwd=str(repo), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    lines: queue.Queue[str | None] = queue.Queue()

    def drain():
        for line in process.stdout or []:
            lines.put(line.strip())
        lines.put(None)

    threading.Thread(target=drain, daemon=True).start()
    deadline = time.monotonic() + 20
    captured: list[str] = []
    while time.monotonic() < deadline:
        try:
            line = lines.get(timeout=1)
        except queue.Empty:
            continue
        if line is None:
            break
        captured.append(line)
        if line.startswith("READY "):
            return process, f"http://127.0.0.1:{int(line.split()[1])}/router-board"
    raise RuntimeError("临时 serve 未就绪：" + " | ".join(captured[-5:]))


def stop(process: subprocess.Popen | None) -> None:
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()


def run(exe: Path, repo: Path) -> int:
    prod_before = listener_pid(3931)
    before = {pid for _, pid, _ in windows_with(TITLE_TOKEN)}
    serve, url = start_serve(repo)
    log_path = Path(tempfile.mkdtemp(prefix="router-desktop-smoke-")) / "app.log"
    evidence: dict[str, object] = {"exe": str(exe), "board_url": url, "prod_pid_before": prod_before}
    app_process = None
    try:
        evidence["board_http"] = http_status(url)
        env = dict(os.environ, ROUTER_BOARD_URL=url, ROUTER_DESKTOP_LOG=str(log_path))
        app_process = subprocess.Popen([str(exe)], cwd=str(repo), env=env)

        deadline = time.monotonic() + 40
        found: list[tuple[int, int, str]] = []
        while time.monotonic() < deadline:
            found = [w for w in windows_with(TITLE_TOKEN) if w[1] not in before]
            if found and log_path.exists():
                break
            time.sleep(0.25)

        evidence["window_found"] = bool(found)
        evidence["window_pid"] = found[0][1] if found else None
        evidence["window_image"] = image_name(found[0][1]) if found else None
        evidence["window_title"] = found[0][2] if found else None
        child_classes = classes_of_children(found[0][0]) if found else []
        evidence["webview2_child"] = any(
            "Chrome_WidgetWin" in name or "WebView" in name for name in child_classes
        )
        evidence["url_in_log"] = log_path.exists() and url in log_path.read_text(encoding="utf-8", errors="replace")
        evidence["prod_pid_after"] = listener_pid(3931)
        evidence["prod_untouched"] = prod_before == evidence["prod_pid_after"]

        if found:
            ctypes.windll.user32.PostMessageW(found[0][0], WM_CLOSE, 0, 0)
        if app_process:
            try:
                app_process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                evidence["window_close_exit"] = False
            else:
                evidence["window_close_exit"] = True
        evidence["window_gone"] = not [w for w in windows_with(TITLE_TOKEN) if w[1] not in before]

        ok = (
            evidence["board_http"] == 200
            and evidence["window_found"]
            and evidence["window_image"] == EXE_NAME
            and evidence["webview2_child"]
            and evidence["url_in_log"]
            and evidence["prod_untouched"]
            and evidence.get("window_close_exit") is True
            and evidence["window_gone"]
        )
        evidence["result"] = "PASS" if ok else "FAIL"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 0 if ok else 1
    finally:
        if app_process and app_process.poll() is None:
            app_process.terminate()
        stop(serve)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True)
    parser.add_argument("--repo", default=None)
    args = parser.parse_args()
    exe = Path(args.exe).resolve()
    repo = Path(args.repo).resolve() if args.repo else Path(__file__).resolve().parents[1]
    if not exe.is_file():
        print(f"exe 不存在：{exe}", file=sys.stderr)
        return 2
    return run(exe, repo)


if __name__ == "__main__":
    raise SystemExit(main())
