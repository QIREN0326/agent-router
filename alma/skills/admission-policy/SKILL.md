---
name: admission-policy
description: 准入裁决（P1）——派发前用 facts→decision 纯函数过 15 个 typed 错误码；双锁 checkout 防并发（后到者拿 ADMISSION_DENIED_LEASE_HELD，不静默排队）。判定只看事实包，不看措辞；ROUTER_ADMISSION=legacy 可整体旁路（回滚）。
---

# 准入裁决（P1 / 来源 Paperclip）

> 出处：paperclip@629281b1 `server/src/modules/execution-admission`（MIT，重写）。
> 权威实现：`core/admission.mjs`（`decideAdmission` / `admit` / `createCheckoutLocks`）。
> 错误码字面量冻结于 `core/tool-contract.mjs`（G7 只增不改）。

## 判定（纯函数，先基础后策略，顺序确定性）

1. 任务存在且 `pending`（`UNKNOWN_TASK` / `TASK_NOT_PENDING`）
2. 席位在花名册且归属一致（`UNKNOWN_ASSIGNEE` / `ROSTER_MISMATCH`）
3. 依赖全 `done`（`DEPENDENCY_UNMET`；依赖 `failed` → `DEPENDENCY_FAILED`）
4. 并发未超上限（`CONCURRENCY_EXCEEDED`）
5. 权限不超 ceiling（`PERMISSION_CEILING`，R2 单调语义：只收紧不放宽）
6. guard 未熔断（`GUARD_BLOCKED`）、预算有余（`BUDGET_EXHAUSTED`）
7. 租约未占（`LEASE_HELD`）、workspace 干净（`WORKSPACE_DIRTY`）
8. 计划图过 C2 不变量（`PLAN_GRAPH_INVALID`）、验证命令在（`VERIFICATION_MISSING`，C3 槽）
9. 幂等键未用过（`IDEMPOTENCY_DUPLICATE`）

多破坏并存 → 命中**表序最前**的码（可预期，禁止"综合报错"）。

## 双锁 checkout（防多 CLI 并发）

- `checkout` 锁（调度侧）与 `execution` 锁（会话侧）分开占位；同 run 重入幂等，跨 run 后到者拿 `LEASE_HELD`。
- TTL 缺省 10 分钟（与 R4 宽限同口径）；过期锁由 `reapExpired()` 回收。

## 回滚

- `ROUTER_ADMISSION=legacy`：整体旁路（`admit()` 直接放行，decision=`legacy-bypass`），落部署清单。
