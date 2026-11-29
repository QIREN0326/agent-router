---
name: budget-ladder
description: R5 预算阶梯 / 终封规则（M4 降级档）——预算按阶梯追加与终封用规则+手工验收执行，补额原语复用 BudgetBook.topUp，不新增 tool/执行器。完整实作留 M5+。
---

# R5 预算阶梯 / 终封（M4 降级档：skill 规则 + 手工验收）

> 口径：按 M4 计划 §2 降级——**不新增 tool/执行器**；阶梯补额沿用 `core/governance.mjs#BudgetBook.topUp`，
> 终封沿用既有探针 `scripts/r5_seal_probe.mjs`（不新写终封器）。
> 上游语义（pin 已补，见 NOTICE）：Ruflo `2d4180f`
> · `plugins/ruflo-mods/hooks/cost/budget.ts:8-24`（`LEVELS 1.0/0.9/0.75/0.5` + `isRaised` 只升阶）
> · `hooks/cost/index.ts:37-100`（每测 stat / 升阶才播报 / spawn 处 deny）+ `hooks/cost/file.ts:13-83`（validateBudget / ladderWindow）
> · `v3/@claude-flow/cli/src/cost/budget-file.ts:14-126`（单一预算文件 / MAX_WINDOWS 8 / ladderWindow 最小额同额短周期 / 原子写）
> · `v3/docs/adr/ADR-508-cost-ladder-gateway-budgets.md` §5（已知缺口：越轮延迟、budget.json 项目可写、拒绝只报一次）
>
> **降级差距（明写）**：`LEVELS` 升阶档位、`ladderWindow` 自动滑窗、文件级预算**本阶未实作**——阶梯由人按 §1 手工执行。
> 关联件：P4 预算 hardstop（`core/governance-p34.mjs#P4BudgetHardstop`）——**阶梯只能加额，不能绕过 hardstop**。

## 1. 阶梯（ladder）规则

- 阶梯档位固定三档（写在任务书里，禁临场加档）：`base`（默认）→ `extend ×2` → `final ×4`。
- 追加只走一条路：人工裁决 → `BudgetBook.topUp({ runId, units, by })`；
  **补额后 `HALTED` 自动回 `RUNNING`**（governance 既有语义），恢复执行仍要过中断裁决（`InterruptController`）。
- 每次补额必须落账：`by` 写清责任人 + 理由（谁批准、为什么加）。
- 阶梯用尽仍不足 → 判失败，**不许无损重试**（与 C1 `stop_unverified` 同口径）。

## 2. 终封（seal）

- 终封时机：本阶账本收口时（开发阶段），对「已完成的预算行为」落一条终封记录。
- 终封方式：`node scripts/r5_seal_probe.mjs`（既有探针，只读+落档，不写 prod）。
- 终封记录三列：`runId` / 最终 `limit·spent·remaining` / 阶梯追加次数。

## 3. 手工验收单（每阶落一次）

1. 跑 `node --test core/test-governance.mjs`（含 `topUp 解除 HALTED` 一例）→ fail=0。
2. 跑 `node --test core/test-governance-p34.mjs`（reservation + hardstop）→ fail=0。
3. 手工演练一次阶梯：`base` 耗尽（HALTED）→ `topUp` → 恢复 → 再耗尽 → 判失败；把四步结果抄进验收单。
4. 终封探针输出落档路径写进验收单。

## 4. 降级声明与回滚

- **降级内容**：阶梯与终封由人按规则执行，不新增 `budget_*` 工具面（P4 扩展位已在 `core/tool-contract.mjs` 预留）。
- **登记位置**：`docs/deployment-checklist.md`「降级登记」栏 + `docs/15-points-status.md` R5 行。
- **回滚**：删本 skill 目录即可（零代码依赖；`topUp`/探针都是既有件）。
- **M5+ 补全**：补 `2d4180f` budget.json 源 pin 行段 → 实作阶梯执行器 + 单测。
