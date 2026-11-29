---
name: scheduling
description: 调度规则（M3）——派发/续派/取消走线程派发 + 本 skill；就绪判定用 core/readiness.mjs（确定性，禁临场发挥）；唤醒三态 coalesce/defer/proceed + 四层公平；放行前必过 C2 图不变量；stop_unverified 禁重试；ROUTER_SCHED=legacy 可整体回退。
---

# 调度规则（M3 / 派发面迁移）

> 权威实现：`core/readiness.mjs`（就绪判定）、`core/sched-native.mjs`（执行框，M4 起默认）、
> `core/wakeup.mjs`（P2 三态/队列/公平）、`core/lease.mjs`（C1 租约）、`core/recover.mjs`（崩溃重放）。
> 上游语义：Paperclip wake-queue（P2）、CrewVela store/executor（C1）；判定细节见 NOTICE。
> 双轨：`core/dispatch.mjs` 按 `ROUTER_SCHED` 选实现——`alma`（默认，本 skill 的判定面）/ `legacy`（旧 `core/scheduler.mjs`）；
> 另有 `ROUTER_LEASE=off`（fail-safe 只告警）、`ROUTER_GOVERNANCE=off`（摘除 P3/P4 收口）。
> 退役清单与回退证据：`docs/m4-retirement.md`、`docs/retirement/m4-retirement.json`。

## 1. 就绪判定（确定性 tool，不看措辞）

- 判定一律调 `judgeTask/evaluateReadiness/simulateKick`（`core/readiness.mjs`），输出枚举：
  `ready` / `blocked` / `dep-failed` / `followup-ready` / `queued` / `skip`，理由随行。
- 依赖语义（与旧 Scheduler 对拍一致）：缺件或 failed → `dep-failed`（**受阻通知一次**）；未全 done → `blocked`；全 done 且不在跑 → `ready`。
- 并发上限：每席位默认 1（skill 规则可调）；超限 → `queued` 排队，不丢不重派。
- **决策对拍**：新旧判定差异必须 100% 一致或进 `docs/whitelists/sched-compare.json`（双签）。

## 2. 派发 / 续派 / 取消（线程派发）

- **派发**：ready（或 followup-ready）→ 按 C5 派单契约模板（`core/dispatch-contract.mjs`）生成任务书 → Alma 线程派发给席位。
- **续派**：终态任务的未起跑 `followup` → `followup-ready`；新轮**必须清掉旧 result**（旧报告已快照进 followup.previousResult），验收以本轮输出为准。
- **取消**：pending → 直接落 `failed` + `Cancelled: <原因>`；active → 终止会话路径（标记 cancelled，收割侧收尾）。
- **受阻通知**：`dep-failed` 每任务只通知一次（blockedNotified 语义），通知走 Alma 线程消息给管理者。

## 3. 唤醒三态 + 四层公平（P2）

- 新唤醒先过 `decideWakeAdmission(facts)`：`coalesce`（并入活跃 run）/ `defer`（延迟队列排队）/ `proceed`（正常放行）。
- 同 issue 同 agent 同 due 的唤醒合并（wakeIds 合账，不双派）；per-issue 延迟队列到期才晋升；**每次释放至多晋升一条**。
- 四层公平序（`fairOrder`）：L1 per-issue FIFO → L2 跨 issue 轮转 → L3 优先级（缺省同级）→ L4 老化兜底（最久者先，防饿死）。
- **放行前必过 C2 图不变量**（`core/plan-graph.mjs`）：跨 runtime 并写必 worktree + 必跨审 + 必 Integrator；不过 = 拒绝放行（warn 模式须落 ledger）。

## 4. 租约（C1）

- 派发即占租约（`core/lease.mjs` acquire，幂等键防双派）；执行中心跳续期；心跳停 → TTL（10min）过期回收。
- **`stop_unverified` 禁重试**：带该标记的 run 回收后永不重派（no_retry），直接报管理者。
- `ROUTER_LEASE=off` = fail-safe：不回收只告警（回滚总表登记）。

## 5. 崩溃重放（recoverInterrupted 并入本 skill）

- 重放候选 = `recoverableTasks()`：`in_progress` 且无活跃执行（含中断的续派轮）。
- 处置二选一（按任务书）：回 `pending` 重新派发，或落 `failed` 交管理者；claim 语义走 `core/claims9.mjs`（CLAIMED 才可重放）。
