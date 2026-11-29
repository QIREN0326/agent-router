---
name: watchdog-liveness
description: P5 看门狗 / liveness 规则（M4 降级档）——以「心跳 + 过期 + 中断现场」判定 run 是否还活着，不新增执行器；命中即按规则处置并留手工验收单。降级执行，完整实作留 M5+。
---

# P5 看门狗 / liveness（M4 降级档：skill 规则 + 手工验收）

> 口径：M4 容量红线优先保 P3/P4（不可裁）与派发面迁移，P5 按计划 §2 **降级为 skill 规则 + 手工验收**，
> 不新增 tool、不新增执行器、不改既有代码。完整实作（源 pin 补齐后）留 M5+。
> 上游语义（pin 已补，见 NOTICE）：Paperclip `629281b1`
> · `server/src/modules/active-run-watchdog/domain/policy.ts:24-92`（静默起点优先级 / 四级判定 / 抑制固定优先级 / 同 run 终态证据）
> · `server/src/routes/liveness.ts:5-19` + `ready.ts:5-17`（无鉴权 / 无 SQL / 无 provider I/O 的探针）
> · `services/recovery/service.ts:251-253`（5m / 15m / 30m 阈值）+ `adapters/deadline-work.ts:12-62`（deadline 而非轮询）
>
> **降级差距（明写）**：上面这些「四级判定 / 阈值分档 / deadline 驱动 / 指纹幂等」本阶**一律未实作**——只有下面的规则与人读验收。
> 仓内已有的等价物：`core/governance.mjs#InterruptController`（中断现场）、`core/lease.mjs`（心跳/过期）。

## 1. 判定（谁来判「还活着」）

- **租约心跳（C1）优先**：`core/lease.mjs` 的到期回收是 liveness 的第一真相源——
  心跳停 → TTL（默认 10min）过期 → 该 run 视为不活跃。
- **进程/看门狗侧**（prod 只读）：`GET /health` 200 + 进程存活 + `logs/router-prod-watchdog.state.json` 的 `misses`。
  本仓规则：`misses > 0` 只**告警**，不自动重启、不写 prod（M5 前零触 prod）。
- **中断现场**：run 已被 `InterruptController` 中断且未裁决 = 明确「不算活着」，必须先人工裁决再谈 liveness。

## 2. 处置（命中不活跃时）

| 现象 | 处置 | 禁止 |
|---|---|---|
| 心跳过期且无在跑会话 | 按 `core/readiness.mjs#recoverableTasks` 列候选，交管理者决定「重放 or 判失败」 | 自动重派（会双写） |
| `stop_unverified` 标记 | 永不重派，直接报管理者 | 重试 |
| 看门狗 `misses > 0` | 记一条告警 + 交 Operator 复核（只读观测） | 重启 prod / 改 watchdog 配置 |
| 中断未裁决 | 停在这里，等人工 `adjudicate` | 绕过裁决恢复 |

## 3. 手工验收单（每阶落一次，写进 `docs/deployment-checklist.md`）

1. `node --test core/test-lease.mjs` → fail=0（心跳/过期/回收三支）。
2. `curl -s 127.0.0.1:3931/health`（只读）→ `ok:true`，记下 `head`。
3. `logs/router-prod-watchdog.state.json` 的 `misses` 值抄进验收单（只读，不改）。
4. 人为造一条「心跳过期」记录（内存 fixture，不碰 prod）→ 确认候选清单与处置结论一致。

## 4. 降级声明与回滚

- **降级内容**：不实作 tool（不新增 `watchdog_*` 工具面），不新增执行器；只有规则 + 人工验收。
- **登记位置**：`docs/deployment-checklist.md`「降级登记」栏 + `docs/15-points-status.md` P5 行。
- **回滚**：删本 skill 目录即可（无代码依赖、无 schema 变更）。
- **M5+ 补全**：补 `629281b1` liveness 源 pin 行段 → 再按 M1–M3 模式重写执行器 + 单测。
