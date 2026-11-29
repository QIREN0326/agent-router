# 工具面契约冻结（M1 ① · G7）

> 冻结对象：`core/tools.mjs` 的 `TOOL_SCHEMAS`（MCP 工具的 name / description / inputSchema）。
> 快照：`docs/tools-schema-snapshot.json`（唯一真相，机读）。Alma 侧镜像：`alma/mcp/board-tools.manifest.json`（D14）。
> 门：`node scripts/schema-snapshot.mjs --check`（G7，exit 0 = 契约未变）。

## 1. 冻结口径：只增不改

| 变更 | 允许？ | 做法 |
|---|---|---|
| 新增工具 | 可以 | 改 `TOOL_SCHEMAS` → `--write` → 当阶 ledger 记一笔 |
| 新增可选字段/描述措辞（不影响调用面） | 可以 | 同上；G7 会红一次，重写快照即恢复 |
| 改必填字段 / 删字段 / 改类型 / 改名 / 删工具 | **不可以** | 走「快照更新签字」（Planner + Evaluator 双签，写入当阶 ledger）；否则 G7 红 = 阻断进阶 |
| 预留位（P1 15 错误码 / C4 三工具 / P3 两工具 / P4 两工具） | 只增不改 | 改字面量 = G7 红 = 回滚该改动 |

理由：外部 CLI 通过 board MCP 调用面是**跨版本契约**；M2 起 `board MCP server` 要直连新状态源，
调用方不能因为内核换实现而改参数。

## 2. 预留位（M1 冻结，M2+ 落地）

- **P1 准入 15 错误码**：`core/tool-contract.mjs` 的 `P1_ERROR_CODES`（`ADMISSION_DENIED_*`）。
  M2 落地 P1 时按 Paperclip `execution-admission` 的实现逐条校准，**只允许改注释/补位**。
- **C4 三工具占位**：`open_session` / `send_session` / `close_session`，各带三级回执分级
  （`accepted` / `progress` / `terminal`）。M2 实作时三工具从「reserved」转正，仍然只增不改。
- **P3 结算账本 2 工具扩展位（M4 新增，仍 reserved）**：`settle_run` / `read_settlement`。
  M4 的 P3 **实作**不在工具面，而在执行器侧：`core/governance.mjs#Ledger` 就地复用 +
  `core/governance-p34.mjs#P3SettlementLedger`（结算 5 步序投影）。工具形状先占位，**转正要走快照更新签字**。
- **P4 预算 hardstop 2 工具扩展位（M4 新增，仍 reserved）**：`reserve_budget` / `read_budget`。
  实作 = `core/governance.mjs#BudgetBook` + `core/governance-p34.mjs#P4BudgetHardstop`（reservation + guard 两档）。

> M4 的 reserved 段因此是 `15 + 3 + 2 + 2`（P1 错误码 / C4 / P3 / P4）。改这四个预留位的**任何字面量** = G7 红 = 回滚该改动。

## 3. 用法

```bash
node scripts/schema-snapshot.mjs --check     # G7：与冻结快照 diff=0
node scripts/schema-snapshot.mjs --write     # 重写快照 + Alma manifest（变更须落账）
node scripts/schema-snapshot.mjs --check --json
```

`--check` 输出三类问题：`added`（快照缺实时工具）/ `removed`（快照有、实现无）/ `changed`（同名字段不同），
另有 `reserved`（预留位漂移）与 `manifest`（Alma 镜像漂移）。

## 4. 当前冻结面（10 个工具）

`create_task` · `followup_task` · `cancel_task` · `list_tasks` · `get_task` · `update_task` ·
`send_message` · `read_inbox` · `get_roster` · `finish_run`

（`consult` 等附加工具由 Router 运行时注入 `extra`，不在冻结面内；其形状由注入方负责。）

## 5. 与 M2 的关系

M2 的 board MCP server 直连新状态源时，**必须**先跑 G7：快照 diff=0 才允许改实现。
C4 三工具转正时，快照新增三条 `name`，当阶 ledger 记「新增（非修改）」。
