---
name: plan-graph-invariants
description: 派发与验收前的计划图不变量（C2）——跨 runtime 并行实现必须独立 worktree、必须跨 runtime 只读复审、必须由 Integrator 汇总全部复审。放行前调用 core/plan-graph.mjs 的确定性校验；不通过就拒绝放行。
---

# 计划图不变量（C2 / 来源 CrewVela）

> 出处：crewvela@51525c6 `src-tauri/src/multi_agent/plan_validation.rs:23-120`（MIT，重写）。
> 权威实现：`core/plan-graph.mjs`（`validateParallelReviewGraph` / `planGraphGate`）。本 skill 只写规则与口径。

## 何时触发

- 派单前（就绪判定）—— 计划里出现**跨 runtime 并行实现**时。
- 每阶验收门前置 —— 复杂派单计划要进 ledger 前。

## 不变量（四条，硬）

1. **独立 worktree**：并行的实现任务必须 `workspace=worktree`。共享目录并行 = 提交无法审计 = 拒绝。
2. **跨 runtime 只读复审**：每个实现任务必须有至少一个 `role=reviewer` 的 `workspace=readonly` 任务依赖它，且复审者的 runtime 与实现者的 runtime **不同**。
3. **Integrator 汇总**：必须存在 `role=integrator` 的任务，且**全部**复审任务都是它的依赖。缺一个复审没被汇总就拒绝。
4. **Integrator 也用 worktree**：集成任务同样 `workspace=worktree`。

触发条件：实现任务 ≥ 2 **且** 涉及的 runtime ≥ 2 时才启用这组不变量；单实现/单 runtime 的图直接放行（不虚构违规）。

## 判定与放行

- 校验是纯函数：只吃图（agents + tasks），不读盘、不派发、不改状态。
- `planGraphGate(graph)`：`enforce`（默认）= 有违规就 `ok:false` 并给出 `C2_*` 码；`warn` = 放行但标记 `degraded:true`。
- **降级到 warn 必须落 ledger**（当阶证据里写清：哪个任务、为什么降级、谁批准）。默认 enforce。

## 违规码（账本与告警都按码引用）

| 码 | 含义 |
|---|---|
| `C2_NO_WORKTREE` | 并行实现任务没有独立 worktree |
| `C2_NO_CROSS_REVIEW` | 缺（或同 runtime 的假）跨审任务 |
| `C2_NO_INTEGRATOR` | 缺 Integrator，或有复审未被汇总 |
| `C2_INTEGRATOR_NOT_WORKTREE` | Integrator 任务没用自己的 worktree |

## 反面清单

- 不要用「同一 runtime 的两个席位互审」冒充跨审。
- 不要用「先合再补审」绕过 Integrator 汇总。
- 不要把 warn 当默认档；warn 是事故处置手段，不是配置偏好。
