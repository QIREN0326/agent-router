# Agent Router 桌面窗口版（Windows）

双击一个 exe，弹出原生窗口显示 `/router-board` 协作大盘。窗口用系统 WebView2 Runtime
（pywebview + pythonnet），**不启动浏览器**；后端复用仓库里已有的只读 serve，不新增写接口。

## 产物

- 路径：`desktop-app/dist/router-board-desktop.exe`
- 体积：**约 13.96 MB（13.3 MiB；每次构建有百字节级浮动）**；对照现有 Node SEA `router-prod.exe` 87,389,184 字节（83.3 MiB）
- 依赖：Windows + 系统 WebView2 Runtime；“自带 serve”模式还需要 PATH 上有 `node`。

## 构建

前置：Python 3.11（`python` 在 PATH 上），pip 可访问默认源。首次构建自动建 venv 并装
`pywebview` / `pythonnet` / `pyinstaller`。

```bash
cd D:/HermesData/agent-router-fork
python desktop-app/build.py            # 首次含依赖安装
python desktop-app/build.py --skip-install   # 依赖已就绪时，只重新打包
```

产物落在 `desktop-app/dist/`，中间物在 `desktop-app/build/`（两者均 gitignored）。
重新构建前先关掉正在运行的窗口，否则 Windows 会锁住 exe。

## 运行与后端选择

直接双击 exe。选后端的顺序：

1. `--url` 参数或环境变量 `ROUTER_BOARD_URL`（只接受本机 `http://127.0.0.1|localhost|::1`）；
2. 探测 `http://127.0.0.1:3931/router-board`，返回 200 就复用现有服务（默认）；
3. 探测不到时，启动仓库自带的 `web/router-status.mjs`（`desktop-app/serve-local.mjs`
   包装，端口 0 = 随机），窗口关闭时一并结束该子进程。

可选项：`--repo <仓库根>`、`--probe-port <端口>`、`--local-port <端口>`、`--print-url`
（只解析并打印地址，不弹窗）。日志：`ROUTER_DESKTOP_LOG=<文件>` 把启动记录落盘，
便于无控制台的窗口程序排查。

注意：本程序**不结束、不重启** 3931 上的常驻进程；不读取或修改任何配置/凭据。

## 实测（本机）

```bash
python desktop-app/smoke.py --exe desktop-app/dist/router-board-desktop.exe
```

脚本在随机端口起临时 serve，用环境变量指给 exe，然后用 Win32 API 检查窗口标题、
`router-board-desktop.exe` 进程、WebView2 子控件、/router-board 200、3931 监听 PID
前后不变、关窗后进程退出。只关自己启动的进程。最近一次实测：result=PASS
（board_http=200，window_image=router-board-desktop.exe，webview2_child=true，
prod_pid_before=prod_pid_after=93744）。

## 单测

```bash
npm test                                                        # 仓库 Node 单测（含 serve-local.test.mjs）
python -m unittest discover -s desktop-app/tests -p "test_*.py" # Python 纯逻辑单测
```

最近一次：`npm test` tests=256 / pass=252 / fail=0 / skipped=4；Python 6/6 通过。
`skipped=4` 是仓库原有的本机能力缺失跳过（如 ZCode 思考档位注册表），与本次改动无关。

## 文件

- `app.py` — 地址选择、进程管理、窗口创建
- `serve-local.mjs` — 复用 `createStatusServer` 的临时只读 serve（端口 0）
- `build.py` — PyInstaller onefile 打包（含 WebView2 互操作 DLL）
- `smoke.py` — 本机窗口/端口/不干扰 prod 的实测脚本
- `tests/` — Python 与 Node 单测

## 接进 SEA / 发布链的建议

- 现状：现有 `dist/router-prod.exe` 是 Node SEA（约 83 MiB）的 **serve 进程**，本目录产物是
  **只看窗口**，两者互补；窗口默认直接复用 SEA 在 3931 上的服务，不改它的任何行为。
- 发布：在 `scripts/sync-version.mjs` 生成 `VERSION` 后构建，把 exe 重命名为带 git HEAD 的
  `router-board-desktop-<head>.exe` 一起放进 `dist/`；`VERSION` 已是运行时版本单源，
  可以在窗口标题或 `--print-url` 之外加一个 `--version` 子命令读它。
- CI：增加 `python desktop-app/build.py --skip-install` + `python desktop-app/smoke.py` 两步；
  冒烟脚本已把“不碰 3931”做成断言，可在有桌面的自托管 runner 上跑。
- 体积：13.3 MiB 已远小于 Electron/SEA；如需再小，可去掉 x86 互操作 DLL 只留 win-x64
  （省约 8 KB，收益很小），不建议为此牺牲兼容性。
