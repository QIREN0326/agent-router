# ADR · 桌面壳（WebView2）与分发链定位（D8，M2 / 轨 C-A）

- 状态：**已决**（2026-11-29，M2 轨 C-A 盘点 + 方案落档）
- 关联：spec v3 §5（轨 C）；`desktop-app/**`（prod 差值 2 commits，8 files，+828/-0）

## 一、现状盘点（`13d8bce..f001c26` 逐文件归类）

| 文件 | 归类 | 说明 |
|---|---|---|
| `desktop-app/app.py`（253 行） | 壳主体 | pywebview + pythonnet 起 WebView2 窗口加载 `/router-board`；不内嵌写路径 |
| `desktop-app/build.py`（86 行） | 构建链 | venv + pywebview/pythonnet/pyinstaller 打包；产物 `desktop-app/dist/router-board-desktop.exe`（约 14MB，gitignored） |
| `desktop-app/serve-local.mjs`（50 行） | 后端探测/自带 serve | 顺序：`ROUTER_BOARD_URL`/`--url`（仅本机）→ 探测 3931 `/router-board` → 自带 `web/router-status.mjs` 随机端口 |
| `desktop-app/smoke.py`（210 行） | 演练/验收脚本 | Win32 验窗口标题、WebView2 子控件、/router-board 200、3931 PID 不变、关窗退净 |
| `desktop-app/tests/`（2 文件） | 测试 | `serve-local.test.mjs` + `test_app.py` |
| `desktop-app/README.md`（81 行） | 文档 | 产物体积/构建/后端选择/实测记录 |
| `.gitignore`（+6 行） | 构建产物排除 | venv/build/dist/__pycache__ |

**结论**：2 commits 纯 desktop-app、内核零改动（与版本账一致）；壳是**投影面**（§2.1#15），不属内核迁移面。

## 二、决策

1. **壳职责定死**：WebView2 容器只加载只读大盘（router-board/router-status 同源），窗口生命周期/托盘/开机自启归壳；**零写路径**。
2. **与 web 共读路径**：壳不自建数据面。M1–M4 期间维持 board.json 投影读；M5 后若开轨 E 再改接新状态源。壳**不进** `scripts/state-compare.mjs` 对拍面。
3. **版本单源绑定**：壳启动日志打印 head（与 exe `/health.head` 同口径）；壳构建产物版本从 `VERSION` 单源读取，禁止壳内硬编码版本（G2 口径）。
4. **WebView2 Runtime 缺失 = 明确引导**（Evergreen 安装指引），不静默失败；启动失败落壳日志（P5 liveness 证据格式消费）。
5. **分发链三纪律照抄 spec §5.2**：SEA 四步、`VERSION` 唯一真相源、watchdog/XML/symlink M1–M4 只读——壳的打包（C-B 演练）不触 dist 既有 exe、不触 prod。

## 三、阶段验收（轨 C）

| 阶段 | 本 ADR 对应动作 | 验收 |
|---|---|---|
| C-A（M2，本次） | 盘点表 + 本 ADR 落档 | 文档两件齐 |
| C-B（M3） | 壳打包演练（不发布）；WebView2 缺失/正常两态日志 | 两态演练记录 |
| C-C（M4） | SEA 四步重打合入 | 新 exe version==HEAD + gate 过 |
| C-D（M5） | 切流合流 | 见 spec §5.3 |
| C-E（M6） | sha/size 封版入文档总表 | GX5 |

## 备选（被否）

- **壳内嵌写路径（本地直控 router）**：违反投影面定位，M1–M5 的 prod 只读红线会被壳的自动行为打破。否。
- **壳自建第二读数据面**：双真相源风险（S3/S8 尺）。否。
