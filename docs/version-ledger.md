# 版本账（M1 落档 · spec §0.1/§0.2）

> 采集时间：2026-11-29（本分支 `feat/alma-native`，从 `f001c26` 起）。
> 纪律：本表只记录**实测值**；与 spec 计划值不一致的地方，标「实测偏差」并说明，不改规格。

## 0. M5/M6 更新（当前真值）

| 项 | 实测值 | 采集方式 |
|---|---|---|
| 分支 | `feat/alma-native`（`main` 与之同点，M5 已 FF 合流；M6 只在 feat 上提交） | `git branch --show-current` |
| 封版 sha | `35581e8`（M1–M4 合流 517263d + M5 运维 hotfix G6-pid 动态化） | `git rev-parse --short HEAD` @ M6 开工 |
| prod exe | `dist\router-prod.exe` → HardLink → `router-m4.exe`，sha16 `64f233683a72b67e` | 进程 `Path` / `.Target` / `sha256sum` |
| prod 进程 | pid **96900**（`router-prod`，唯一） | `/health.pid` + `Get-Process` |
| prod `/health` | `200 · ok:true · backend=pg · pg_target 127.0.0.1:5434 · strict_pg=false · head=35581e8 · head_source=env:ROUTER_EXE_HEAD · built_at=unknown` | `GET 127.0.0.1:3931/health` |
| `VERSION` | `35581e8`（M6 **未改**） | `cat VERSION` |
| watchdog | `misses=0` / `lastStatus=up`（M5 三周期 + M6 只读复核） | `logs/router-prod-watchdog.state.json` |
| 测试基线（M6 实测） | `node --test` → tests **365** / pass **361** / fail **0** / skipped **4**（M6 新增 7 例：回滚总表门单测） | 本机全量跑 |
| G2 | 封版提交前绿（`VERSION == HEAD == 35581e8`）；M6 提交后因 HEAD 前进而**红**，消红须下一 prod 窗口重启或 F3 合流成组写 `VERSION`（见 `docs/ci-gates.md` M6 行） | `node scripts/sync-version.mjs --check` |

## 1. 本仓与 prod（M1 快照 · 历史）

| 项 | 实测值 | 采集方式 | 说明 |
|---|---|---|---|
| 分支 | `feat/alma-native` | `git branch --show-current` | 从 `f001c26` 建；已推 `qr/feat/alma-native` |
| 分支基点 | `f001c26` | `git log --oneline -1` | desktop-app 收尾提交 |
| prod exe | `13d8bce`（L20 watchdog 切换） | `/health.head` | 运行中，迁移期零触碰 |
| prod 进程 | pid **93744**（`router-l20`），存活 | `Get-Process -Id 93744` | 只读观测 |
| prod `/health` | **200**，`backend=pg`，`pg_target=127.0.0.1:5434`，`strict_pg=false` | `GET 127.0.0.1:3931/health` | 只读 |
| prod head 来源 | `file:D:\HermesData\agent-router-fork\VERSION` = `13d8bce` | `/health.head_source` | **见下方 G2 说明** |
| watchdog | `misses=0`，`lastStatus=up` | `logs/router-prod-watchdog.state.json` | 只读 |
| 测试基线（本次实测） | `node --test` → tests **256** / pass **252** / fail **0** / skipped **4** | 本机全量跑 | **实测偏差**：spec 记 235/231/0/4，本仓因 L13–L20 与 desktop 期新增用例而增长；判据仍为 fail=0 |
| qr/main 与 main | `qr/main == main == f001c26` | `git rev-list --left-right --count` | 迁移期不推 main |
| `13d8bce..f001c26` 差值 | 2 commits，纯 `desktop-app`（8 files，+828/-0） | `git diff --stat` | 内核零改动；迁移期禁止再扩大 |

### G2（版本单源门）实测状态：**红（已知，待 Operator 决定）**

- `node scripts/sync-version.mjs --check` → exit **1**：`VERSION drift: file=13d8bce HEAD=<branch head>`。
- 根因：`VERSION` 是 **prod 运行时真相源**（`/health.head_source` 明写 `file:...\VERSION`）。把它重写成分支 head 会直接改变 prod 汇报的 `head` 字段 = **触碰 prod 状态**，与「M1 零触 prod」冲突。
- 因此 M1 **不执行** `sync-version`（不写 `VERSION`）。G2 在 M1 记「红 + 原因」，在 M5 切流窗口内由 Operator 与 symlink 切换一并处理（新 exe 打包时注入 `ROUTER_EXE_HEAD`，`VERSION` 与 symlink 同时落位）。
- 这不构成「带病进阶」：G2 的失败是**已登记已知项**，不是新引入的双源；本阶未新增任何版本文件。
- 另注：`VERSION` 在 `.gitignore` 内（构建产物），仓内不追踪，不存在第二版本源。

## 2. 三家机制源（只读 pin）

| 源 | 路径 | pin（实测 HEAD） | 许可证 | 与 spec 的差异 |
|---|---|---|---|---|
| CrewVela | `D:/HermesData/external/crewvela` | `51525c6` | MIT（CrewVela contributors） | 无 |
| Paperclip | `D:/HermesData/external/paperclip` | `629281b1` | MIT（Paperclip AI） | 无 |
| Ruflo | `D:/HermesData/external/ruflo` | `2d4180f` | MIT（ruvnet） | spec 记「brief 3.71.0 / 实测 3.80.12」，以仓 HEAD 记账；版本号差异留痕不阻塞 |

只读纪律实测：三仓 `git status --porcelain` 均为空（`scripts/license-check.mjs` 每个阶跑，见 G3 输出）。

## 3. 红线自检（M1 全程）

- prod：只读（`/health`、进程查询、watchdog 状态文件读取）；零重启、零 symlink 操作、零 dist 覆盖。
- secrets：未读取、未写入任何密钥；`data/`、`logs/` 未提交。
- 工作树：每个提交单一主题，可单独 `git revert`。
