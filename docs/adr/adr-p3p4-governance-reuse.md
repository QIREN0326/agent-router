# ADR · P3/P4 架构归属：复用 `core/governance.mjs`（选项 A，M4 拍板）

- 状态：**已决**（2026-11-29，选项 A；用户/M5 总控拍板，Developer 落档实作）
- 决策人：用户 + 总控（PM）；Developer 负责接线与验收
- 关联：`work/plan-2026-11-29-M4.md` §3、§4（S4/S5）；`core/governance.mjs`、`core/governance-p34.mjs`、`core/tool-contract.mjs`

## 背景

15 点里 **P3（结算账本）/ P4（预算 hardstop）不可裁**，必须随 M4 交付。仓内已有 `core/governance.mjs`（R3 期自建，622 行、带 `core/test-governance.mjs` + `scripts/r3_gov_probe.mjs`），
它已实现 ① 账本 `Ledger` ② 双轨审批 `ApprovalRegistry` ③ 预算簿 `BudgetBook` + `ToolGateway`（含硬停 + 中断现场）④ 中断原语 `InterruptController`。
但它属 **R 系列编号体系**，与 15 点（C/P/R 三源）体系没有声明映射；P3/P4 的对外 tool 形状也未进 `core/tool-contract.mjs` 的冻结 reserved 段。

选项：
- **A（复用）**：把 `Ledger`/`BudgetBook` 就地接为 P3/P4，补 tool 形状入 contract 的 reserved 段，声明映射。工作量小、风险低、复用已有测试；但要接受它**非逐行 faithful `629281b1`**。
- **B（重写）**：先补 `629281b1` 源 pin，再照 M1–M3 模式重写 `core/settlement.mjs` / `core/budget.mjs` + 测试。faithful，但工作量大、要动 contract 冻结门。

## 决策（选项 A，立即生效）

1. **P3 结算账本 = `core/governance.mjs#Ledger` 的结算投影**（`core/governance-p34.mjs#P3SettlementLedger`）。
   5 步序 `open → authorize → halt → adjudicate → close` 是**本仓对 Ledger 事件序的规范化口径**，不是上游逐行还原。
2. **P4 预算 hardstop = `BudgetBook` + `ToolGateway.authorize` + `InterruptController`**，
   `core/governance-p34.mjs#P4BudgetHardstop` 只补「预留（reservation）→ 提交/释放」与 `guard()` 两档判定，**不改 `governance.mjs` 一行**。
3. **映射书面化**：`core/governance-p34.mjs#GOVERNANCE_POINT_MAP` 逐点声明实作、fidelity、证据、门、回滚；`assertPointMap()` 把它做成可测断言（P3/P4 必须 `landed`，P5/C3/R5 必须 `degraded` 且有 skill 落点）。
4. **faithful 化留 M5+**：补 `629281b1` 的结算/hardstop 行段后再做「逐行对齐」加固项，属独立变更，不混进 M4。
5. **tool 形状先留扩展位**：`core/tool-contract.mjs` 新增 `P3_TOOL_PLACEHOLDERS`（`settle_run` / `read_settlement`）与 `P4_TOOL_PLACEHOLDERS`（`reserve_budget` / `read_budget`），**状态 = reserved，不进 `TOOL_SCHEMAS`**。要转正就是改 G7 冻结面 → 必须走「快照更新签字」。
6. **双轨可切**：`ROUTER_GOVERNANCE_MODE=monitor`（默认，只记不拦）/ `enforce`（耗尽硬停）；`ROUTER_GOVERNANCE=off` 完全不挂（等价 legacy）。

## 后果

- M4 内 P3/P4 立即可用且有测（`core/test-governance-p34.mjs`，10 例），派发面重接线不背「新写结算内核」的风险。
- 账本/预算只有**一套实现**（`governance.mjs`），不存在「双账本」事故面。
- 明确的技术债：**P3/P4 不是 `629281b1` 的逐行还原**——已写入 `GOVERNANCE_POINT_MAP[P3|P4].fidelity` 与 NOTICE 行段，M5+ 单独加固。

## 备选（被否）

- **重写（选项 B）**：需先补源 pin + 重写两模块 + 改 contract 冻结门，与 M4「容量优先保不可裁可用 + 回滚可控」冲突。否。
- **只声明映射、不接执行器侧**：P3/P4 会停在「有类但没人调用」，等于 M4 交了空壳。否——本阶已把 `ToolGateway` 经 `bindRouterGovernance` 挂到 `rpcCtx.governance`（`tools.mjs#callTool` 的收口点）。
