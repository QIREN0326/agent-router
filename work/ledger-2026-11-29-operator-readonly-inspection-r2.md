# 巡检账本 · agent-router-fork 常规只读巡检（第 2 轮 · Operator）

- 巡检时间（本地）: 2026-11-29 19:26–19:29 (+0800)
- 巡检时间（UTC）: 2026-11-29T11:26Z–11:29Z
- 执行者: Operator（Alma 托管专员）
- 模式: **只读**（不重启 / 不 kill / 不改跟踪文件 / 不碰 secrets / 不写配置）；本账本是唯一交付物（`work/` 新增文件）
- 仓库: `D:\HermesData\agent-router-fork`
- 分支: `feat/alma-native` · HEAD: `cc957fb01a698a2507afe27125ab4bd246f9ce2d`（`M7/stress: readiness O(n2)修复(762x)+隔离压测套件+Evaluator独立复验签字`）
- 结论: **PASS（7/7）** · 附加观察 6 条，均不改变结论

## 1. 逐项结论

| # | 检查项 | 判据 | 实测 | 结论 |
|---|---|---|---|---|
| 1 | git clean / 分支 / HEAD | 无改动无未跟踪；分支 feat/alma-native；HEAD=cc957fb | `git status --porcelain` = **0 行**；branch `feat/alma-native`；HEAD **cc957fb**；stash 0；无 detached | **PASS** |
| 2 | qr/main 与 qr/feat 同步 | 本地 = 跟踪引用 = 远端真值（ls-remote） | main `40e9f9e` = qr/main = qr `refs/heads/main`；feat `cc957fb` = HEAD = qr/feat/alma-native = qr `refs/heads/feat/alma-native`；`rev-list --left-right --count` 均 **0 0**（无 ahead/behind） | **PASS** |
| 3 | prod pid 存活 | 进程在、单实例、pid 自洽 | **pid 77420** 存活，`D:\HermesData\agent-router-fork\dist\router-prod.exe`，启动 12:26:40，已运行 **7.04h**；`tasklist` 仅 1 行实例；`/health.pid=77420`、watchdog `procs=1` 三处一致 | **PASS** |
| 4 | /health 200 且 head 自洽 | HTTP 200 + head 与发布口径一致 | `HTTP 200`（280 B）：`ok=true, service=router, backend=pg, pages=true, degraded_reason=null, strict_pg=false, pg_target=127.0.0.1:5434(pg-url), head=40e9f9e, head_source=env:ROUTER_EXE_HEAD, pid=77420`；head 与 `VERSION`(=40e9f9e)、`main`、watchdog 记录**四源一致** | **PASS** |
| 5 | 面板与 api 全 200 | 全部只读面 200 | 见 §2：**13/13 条 200** | **PASS** |
| 6 | watchdog 最近 2 周期 | 两周期均 up、misses=0、无 action | 19:22:51、19:27:53 均 `CHECK up route=/health http=200 procs=1 pid=77420 action=none head=40e9f9e`；state `{misses:0,lastStatus:"up",lastStart:null}` | **PASS** |
| 7 | PG 关键表计数一致 | 多路径投影互相自洽 | 见 §3：票/事件/守卫/认领/席位**全部自洽** | **PASS** |

## 2. 第 5 项明细（只读端点逐条）

服务：`http://127.0.0.1:3931`（prod 端口；`scripts/stress-newchain.mjs` 亦标注 `PROD_PORT=3931`）。

| 端点 | 状态 | 大小 |
|---|---|---|
| `/health` | **200** | 280 B |
| `/` | **200** | 576 B |
| `/router-board` | **200** | 5777 B |
| `/router-board.css` | **200** | 22380 B |
| `/router-board-page.mjs` | **200** | 28807 B |
| `/router-board.mjs` | **200** | 13416 B |
| `/api/route` | **200** | 90 B |
| `/api/groups` | **200** | 821 B |
| `/api/ops` | **200** | 4411 B |
| `/api/settings` | **200** | 300 B |
| `/api/delivery` | **200** | 16874 B |
| `/api/runs` | **200** | 182 B |
| `/api/ticket?id=1` | **200** | 26127 B |

- 面板侧 4 个静态面（board / css / page.mjs / board.mjs）+ 根状态 `/` 全部 200，`pages=true`。
- 说明：`/api/ticket` 需合法 id；本次 `id=1`、`id=2` 均 200（非法 id 返回 503 属错参语义，非故障）。

## 3. 第 7 项明细（PG 计数交叉对拍）

方法：不直连 SQL（无 psql、shell 无连接串、且不碰 secrets），改用 router 自身的**独立 PG 投影端点**交叉对拍（`/`、`/api/ops`、`/api/ticket`、`/api/settings`）。

| 不变式 | 路径 A | 路径 B | 一致 |
|---|---|---|---|
| 未结票数 | `/` `tickets_open=2` | `/api/ops` `tickets[]` len=**2**（T1 pending/code、T2 pending/page） | ✔ |
| 事件总数 | `/api/ops` `events[]` len=**2**（seq 1、2，均 `task:done`/router） | 逐票 `T1=1` + `T2=1` = **2** | ✔ |
| 守卫触发 | `/` `guards_triggered=0` | `/api/ops` `guards_triggered=0`；`halted=false` | ✔ |
| 认领三查 | `claims.ok=true`、`claims.checked=2` | `danglingClaimed=[]`、`brokenLocks=[]`、`terminalMismatch=[]` | ✔ |
| 席位集合 | `/api/settings` `seats`=5（opencode,kilo,omp,cline,pi） | `/api/ops` `registry.seats[]` len=5（同集合）、`localRows=5` | ✔ |
| 注册表余量 | `externalRows=8`、`strategy[]`=13、`version=3`、`retired_kinds[]`=1 | 与 `/api/settings.catalog` 8 项能力集无冲突 | ✔ |
| 设置表稳定性 | `backend=pg`、`updated_at=2026-11-24T11:14:51.432Z`、`updated_by=l3-probe` | 与上一轮巡检基线**完全一致**（未被改写） | ✔ |

## 4. 附加观察（不影响 PASS）

1. **prod head(40e9f9e) ≠ 工作 HEAD(cc957fb)**：prod 运行 12:26 构建，未包含 19:22 的 M7 提交。`VERSION`(=40e9f9e) 由 SEA 构建注入且被 `.gitignore:/VERSION` 排除，属 M5「VERSION 不动、head 由 `ROUTER_EXE_HEAD` 注入」既定口径；与上一轮基线（feat HEAD 63a0b3a / prod 40e9f9e）同型，故判 PASS。若后续要求 prod 覆盖 M7，需走发布流程重建 exe 并重启，**本轮不做**。
2. **`HEAD /health` → 405**：`/health` 仅支持 GET（`content-type: application/json`）。属设计，非故障；健康检查请用 GET。
3. **`/api/delivery` 100 行窗口**：`spans` 返回上限 100（`68 ok:true / 32 ok:false`），而 `/` 报 `spans_24h=279`，差异是**显示截断**而非计数不一致。32 条 `ok:false` 均为 guard 演练的预期拒绝。
4. **`spans_24h` 267 → 279**：其中 2 条来自**本次探测** `/api/route`（`last_routes` 中 11:27:55.185Z / 11:27:55.310Z），其余来自 18:47 后 stress 复跑。属路由决策日志的 volatile 追加，未修改任何文件/配置（见 §6 披露）。
5. **`events_24h=0` vs `events`=2**：最近事件时间戳为 `2026-11-24T11:14:49Z`，已超出 24h 窗口；两者语义不同（窗口计数 vs 全表投影），不构成冲突。
6. **`work/*.md` 账本受版本控制**：既有 8 个 `work/` 交付物已随 `cc957fb` 入库；本账本为**新增未跟踪文件**，按规定**不提交**，故巡检后 `git status` 会且仅会多出本文件 1 行。

## 5. 未覆盖项（明确声明）

- `router_messages` 等**无只读投影**的表未直接核数（需 PG 直连，受"不碰 secrets"约束跳过）。
- 未执行 `git fetch`/`git pull`（避免改动本地引用）；远端真值改用 `git ls-remote` 对拍。
- 未运行 `scripts/sync-version.mjs --check`（避免任何写入可能性；VERSION 口径改由文件与 `/health` 直接对拍）。

## 6. 红线遵守与披露

- 未重启 / 未 kill / 未 taskkill prod（pid 77420 全程存活，启动时间未变）。
- 未修改任何跟踪文件、分支、引用、exe、符号链接；未提交、未推送。
- 未读取任何 API key、连接串、`.env`；`pg_target` 仅记录 host/port/source 三元组。
- 对 prod 仅发 `GET`（`/health`、`/`、`/router-board*`、`/api/*`）与只读命令（`git status/log/ls-remote/rev-parse/ls-files/check-ignore`、`tasklist`、`powershell Get-Process`、读 log/state）。
- **披露**：`GET /api/route` 会追加 volatile 路由 span（+2，见观察 4）；这是该只读端点的固有副作用，未改变任何持久化配置或文件。
