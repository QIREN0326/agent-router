# 巡检账本 · agent-router-fork 常规只读巡检（Operator）

- 巡检时间（本地）: 2026-11-29 15:58:51 MPST
- 巡检时间（UTC）: 2026-11-29T07:58:51Z
- 执行者: Operator（Alma 托管专员）
- 模式: **只读**（不写仓库文件、不重启、不碰 secrets）; 本账本是唯一交付物（`work/` 新增未跟踪文件）
- 仓库: `D:\HermesData\agent-router-fork`
- 结论: **PASS**（7/7 项通过，附加观察 4 条不影响结论）

## 1. 逐项结论

| # | 检查项 | 判据 | 实测 | 结论 |
|---|---|---|---|---|
| 1 | git clean | 工作区无改动/无未跟踪 | `git status --porcelain` 输出 **0 行** | PASS |
| 2 | qr/main、qr/feat 同步位 | 本地 == 远端跟踪 == 远端真值 | main = qr/main = `qr refs/heads/main` = **40e9f9e**; feat/alma-native = qr/feat/alma-native = `qr refs/heads/feat/alma-native` = **63a0b3a** | PASS |
| 3 | prod pid 存活 | 进程在、单实例 | **pid 77420** 存活，`dist\router-prod.exe`，起始 12:26:41，watchdog 记 `procs=1` | PASS |
| 4 | /health 200 且 head==40e9f9e | HTTP 200 + head 一致 | `HTTP 200`，`head=40e9f9e`，`head_source=env:ROUTER_EXE_HEAD`，`backend=pg`，`degraded_reason=null`，`pg_target=127.0.0.1:5434(pg-url)` | PASS |
| 5 | /router-board 与 /api 全 200 | 全部只读面 200 | 见 §2 明细，**13/13 条 200** | PASS |
| 6 | watchdog 最近 2 周期 misses | 两周期均 up、misses=0 | 15:47:51 / 15:52:51 均 `up http=200 procs=1 action=none head=40e9f9e`；state: `misses=0,lastStatus=up,lastStart=null` | PASS |
| 7 | PG 关键表计数一致 | 多路径投影互相自洽 | 见 §3，票/事件/守卫/认领/设置 全自洽 | PASS |

## 2. 第 5 项明细（只读端点逐条）

路由真源：`web/router-status.mjs`（这是 prod exe 实际服务的路由表）。

| 端点 | 状态 | 大小/说明 |
|---|---|---|
| `/router-board` | **200** | 5777 B |
| `/router-board.css` | 200 | 22380 B |
| `/router-board-page.mjs` | 200 | 28807 B |
| `/router-board.mjs` | 200 | 13416 B |
| `/` | 200 | 状态 JSON |
| `/health` | 200 | 280 B |
| `/api/route` | 200 | group=agent-auto |
| `/api/groups` | 200 | 821 B |
| `/api/ops` | 200 | 3949 B |
| `/api/settings` | 200 | backend=pg |
| `/api/delivery` | 200 | 16873 B |
| `/api/runs` | 200 | 1 run |
| `/api/ticket?id=1` | 200 | T1 / 1 event |

- 说明：首轮 `/api`、`/api/health`、`/api/board`、`/api/threads` 探到 404，属**探测路径不存在**（本服务无这些路由，根路径 `/` 即状态面），非故障。
- 说明：`/api/ticket` 无合法数字 id 时返回 503（内含 `ticket id 非法`），是错参语义；改用 `id=1/2/12/T1/T12` 复测**全部 200**，故判 PASS。

## 3. 第 7 项明细（PG 关键表计数一致性）

方法：无 `psql`、shell 无 PG 连接串（且不碰 secrets），因此**不直连 SQL**；改由 router 自身的 **三个独立 PG 投影端点** 交叉对拍（`/`、`/api/ops`、`/api/ticket`）。

| 不变式 | 路径 A | 路径 B | 一致 |
|---|---|---|---|
| router_tickets 未结 | `/` tickets_open = **2** | `/api/ops` tickets = **2** | ✔ |
| router_task_events 总数 | `/api/ops` events = **2** | 逐票 `T1=1` + `T2=1` = **2** | ✔ |
| 守卫触发数 | `/` guards_triggered = **0** | `/api/ops` guards_triggered = **0** | ✔ |
| 认领三查 | `claims.ok = true`, `checked = 2` | `danglingClaimed=[]`, `brokenLocks=[]`, `terminalMismatch=[]` | ✔ |
| 设置表 | `backend=pg`, `seats=5`, `updated_at` 稳定 | 与 registry seats 同集合 | ✔ |

## 4. 附加观察（不影响 PASS，供后续参考）

1. **VERSION 与工作 HEAD 的关系**：`VERSION=40e9f9e`（= prod head = main），但当前检出分支为 `feat/alma-native`（HEAD=63a0b3a）。故 `node scripts/sync-version.mjs --check` 相对**工作 HEAD** 会报漂移——这是 feat 检出的预期现象，**prod 侧 `head=40e9f9e` 不受影响**。
2. **/api/delivery 上限**：`collectDelivery` 取 `span 文件最后 100 行`，故 `delivery.spans.length=100`；与 `/` 的 `spans_24h=267` 差异是**显示截断**，非计数不一致。
3. **32 条 ok:false span**：全部为 `guard:halt`(16) / `guard:depth`(16)，来自 T7/T8 演练；`ok:false` 表示"守卫按预期拒绝派发"，属**预期行为**，非故障。
4. **spans_24h 与 events_24h 不同源**：`spans_24h=267` 来自 span 文件（路由决策），`events_24h=0` 来自 PG `router_task_events`（最近一条为 2026-11-24），语义不同，不构成冲突。

## 5. 未覆盖项（明确声明）

- `router_messages` 等无只读投影的表**未直接核数**（需 PG 直连，受"不碰 secrets"约束跳过）。
- 未执行 `git fetch`（避免改动本地引用）；改用 `git ls-remote` 取远端真值对拍。

## 6. 红线遵守

- 未写入仓库跟踪文件；未重启 / 未 kill / 未 taskkill prod；未改符号链接与 exe；未读取任何密钥或连接串。
- 对 prod 仅做 `GET`（`/health`、`/`、`/router-board*`、`/api/*`）与读日志/状态文件。
