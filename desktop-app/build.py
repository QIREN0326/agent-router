#!/usr/bin/env python3
"""构建单文件 Windows exe（PyInstaller onefile + pywebview/WebView2）。

用法：python desktop-app/build.py [--skip-install]
产物：desktop-app/dist/router-board-desktop.exe
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
VENV = HERE / ".venv"
DIST = HERE / "dist"
BUILD = HERE / "build"
NAME = "router-board-desktop"


def venv_python() -> Path:
    if os.name == "nt":
        return VENV / "Scripts" / "python.exe"
    return VENV / "bin" / "python"


def ensure_env(skip_install: bool) -> Path:
    python = venv_python()
    if not python.is_file():
        subprocess.run([sys.executable, "-m", "venv", str(VENV)], check=True)
    if not skip_install:
        subprocess.run(
            [str(python), "-m", "pip", "install", "--disable-pip-version-check", "-q",
             "pywebview", "pythonnet", "pyinstaller"],
            check=True,
        )
    return python


def webview_lib(python: Path) -> Path:
    output = subprocess.run(
        [str(python), "-c", "import os, webview; print(os.path.dirname(webview.__file__))"],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    lib = Path(output) / "lib"
    if not lib.is_dir():
        raise RuntimeError(f"找不到 pywebview 的 lib 目录：{lib}")
    return lib


def build(skip_install: bool = False) -> Path:
    exe = DIST / (NAME + (".exe" if os.name == "nt" else ""))
    if exe.is_file():
        try:
            exe.unlink()  # PyInstaller 覆盖旧产物；被运行中的窗口锁住时给出人话提示
        except OSError as error:
            raise RuntimeError(f"无法覆盖 {exe}（{error}）；请先关闭正在运行的窗口") from error
    python = ensure_env(skip_install)
    lib = webview_lib(python)
    command = [
        str(python), "-m", "PyInstaller", "--noconfirm", "--clean",
        "--onefile", "--windowed", "--name", NAME,
        "--distpath", str(DIST), "--workpath", str(BUILD), "--specpath", str(BUILD),
        "--hidden-import", "webview.platforms.edgechromium",
        "--hidden-import", "webview.platforms.winforms",
    ]
    # pywebview 冻结后从 _MEIPASS 根找这些互操作 DLL，从 _MEIPASS/win-x64 找 WebView2Loader.dll
    for dll in sorted(lib.glob("*.dll")):
        command += ["--add-data", f"{dll};."]
    for native in sorted((lib / "runtimes" / "win-x64" / "native").glob("*")):
        command += ["--add-data", f"{native};win-x64"]
    command.append(str(HERE / "app.py"))
    subprocess.run(command, check=True, cwd=str(HERE))
    if not exe.is_file():
        raise RuntimeError(f"构建结束但没有产物：{exe}")
    print(f"built: {exe} ({exe.stat().st_size / 1024 / 1024:.1f} MiB)")
    return exe


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-install", action="store_true", help="跳过 pip install（已装依赖时）")
    args = parser.parse_args()
    build(args.skip_install)
