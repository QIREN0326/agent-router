# ADR · PG 后端去留（D7，M2 拍板）

- 状态：**已决**（2026-11-29，M2 F1 随阶落档）
- 决策人：总控拍板；Evaluator M2 复验时一并核
- 关联：spec v3 §2.1#14、§8.2 回滚总表；`core/backend.mjs`、`core/board-pg.mjs`

## 背景

状态面 M2 起迁往 Alma 原生存储（`core/alma-store.mjs`）。PG（`router_tickets` / `router_task_events` / `router_messages` 三表，prod 127.0.0.1:5434）原是 Board 持久化与事件账。迁移后 PG 的角色需要明示，否则会出现「双真相源」或「静默退役」两种事故。

## 决策（三条，全部立即生效）

1. **PG 保留，降级为审计/账本存储，不退役**。M4/M5 的新 exe 保持 `ROUTER_BACKEND=pg` 默认与 `/health` 的 `pg_target`、`strict_pg` 字段口径不变（M5 验收明确要求这三个字段在场）。退役若要做，走**新 ADR**（M6 后另行评估），不得在主序列内顺手删。
2. **`ROUTER_BACKEND=memory` 逃生门永久保留**（`core/backend.mjs` 语义不动：pg 默认硬失败不静默回落，memory 显式选择）。
3. **状态迁移期的对拍口径**：`core/alma-store.mjs`（文件状态源）是 Board 的迁移目标；PG 三表是审计账本，**不参与** `scripts/state-compare.mjs` 的读对拍（对拍面 = board.json vs alma state）。PG 对账沿用既有 `lib/test-version-pg.mjs` / R 系列探针口径。

## 后果

- M5 切流不改变 PG 行为面 → 切流风险面收窄到「进程/调度」而非「数据」。
- 存储分层明确：运行时状态 = AlmaStore（M2 起双写）、审计账本 = PG、快照投影 = board.json（只读）。
- 回滚总表「状态源 `ROUTER_STATE=legacy`」与「backend memory 逃生门」是两个独立开关，互不覆盖。

## 备选（被否）

- **PG 立即退役**：M5 验收需要 `pg_target` 口径，且 prod 长跑 PG 链——退役会同时动状态与运维面，违反「切流风险最小化」。否。
- **PG 升为新状态源**：与「Alma 原生存储」的迁移目标冲突，且引入 DB 依赖到 MCP 直连路径。否。
