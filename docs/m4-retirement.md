# M4 退役清单冻结（派发面解线 · S1/S3）

> 机读真相：`docs/retirement/m4-retirement.json`（`node scripts/retirement-scan.mjs --write` 生成，`--check` 验门）。
> 纪律：**保留文件 + 保留单测 + 只把运行路径解线**（与 herdr 退役同法：删模块要基线重冻双签，不在 M4 内做）。
> 红线：零触 prod、`VERSION` 不动、每步 fail=0、可回滚。

## 1. 冻结口径（8 个目标，两档 wave）

| 目标 | 路径 | wave | 处置 | 回退 |
|---|---|---|---|---|
| scheduler | `core/scheduler.mjs` | **S3** | 移出 router 静态引用图；只经 `core/dispatch.mjs` 动态拉起 | `ROUTER_SCHED=legacy` |
| main-agent-loop | `core/main-agent-loop.mjs` | **S3** | 崩溃重放迁 `core/recover.mjs`；S-MAIN 循环由 scheduling skill 承载 | `git revert` 该提交 |
| rpc | `core/rpc.mjs` | M5-deferred | 保留在运行路径（见 §3） | — |
| claude-main | `lib/claude-main.mjs` | M5-deferred | 保留（主代理会话宿主） | — |
| oneshot-main | `lib/oneshot-main.mjs` | M5-deferred | 同上 | — |
| acp-main | `lib/acp-main.mjs` | M5-deferred | 同上 | — |
| agy-main | `lib/agy-main.mjs` | M5-deferred | 同上 | — |
| zcode-app-server | `lib/zcode-app-server.mjs` | M5-deferred | 同上 | — |

清单里还冻结了**退役前的入口引用快照**（`baseline["router.mjs"].static`）：它是「退役前 router 静态引用了 `core/scheduler.mjs` / `core/main-agent-loop.mjs`」的原始证据，供 M5/M6 复核时对照。

## 2. 运行路径改动（router.mjs）

```text
- import { Scheduler } from './core/scheduler.mjs';
- import { recoverInterrupted } from './core/main-agent-loop.mjs';
+ const { createScheduler } = await import('./core/dispatch.mjs');        // 档位闸
+ const { recoverInterrupted } = await import('./core/recover.mjs');      // 仅 replay 分支
```

- 新增 `core/dispatch.mjs`：`ROUTER_SCHED=alma`（默认）/ `legacy`（一键回旧）→ 只此一处认识具体实现。
- 新增 `core/sched-native.mjs`：判定一律走 `core/readiness.mjs#judgeTask`（与 scheduling skill 同一纯函数），
  执行框（started/queued/blocked/error/idle + active/queued/kick/cancel/drain）与旧 Scheduler 等价。
- 新增 `core/recover.mjs`：`recoverInterrupted` 原生实现，语义与旧 `main-agent-loop` 逐条对齐。

## 3. 一处口径分歧（发现，非自裁）

计划写的是「退役 `rpc/scheduler/main-agent-loop/*-main`」。逐目标看引用面后，退役集合**分两档**，因为有两种读法且结论不同：

- **读法一（广）**：这 8 个模块全部移出运行路径。
  后果：`core/rpc.mjs` 是**工具面传输**（`lib/board-server.mjs` → `/rpc`，`core/test-mcp-direct.mjs` 与 e2e 全依赖它），
  `lib/*-main.mjs` 是**主代理会话宿主**。M4 内退役这两类 = 当场断掉工具调用与主代理会话，与「每步 fail=0 / 零触 prod」直接冲突。
- **读法二（派发面）**：退役对象是**派发面**——判定（scheduler）+ 主代理循环（main-agent-loop）；
  `rpc`（传输）与 `*-main`（会话宿主）的退役前提是 Alma 侧替代件先落地（M5 窗口）。

**本阶按读法二执行**，并把读法一的 6 个目标**冻结在清单里**（`wave: M5-deferred` + `deferred_reason` 写明原因与前提），
不做「静默保留」。这样 M5 接手时清单是现成的，不会出现「以为退了其实没退」的事故面。

## 4. 验收（可复跑）

| 判据 | 命令 | 期望 |
|---|---|---|
| 退役清单门 | `node scripts/retirement-scan.mjs --check` | `targets=8 · 死链=0`，exit 0 |
| 解线 + 反作弊 | `node --test core/test-dispatch-retirement.mjs` | 6 例 fail=0（含「不许删文件装退役」与「门能抓出回退」） |
| 双轨对拍 | `node --test core/test-sched-native.mjs` | 7 例 fail=0（新旧三序逐条一致） |
| 决策对拍脚本 | `node scripts/sched-compare.mjs` | 差异=0 |
| 回退路径实跑 | `ROUTER_SCHED=legacy node --test core/test.mjs` | 11 例 fail=0（e2e 全绿） |

## 5. 回滚

| 场景 | 动作 | RTO |
|---|---|---|
| 原生派发出问题 | `ROUTER_SCHED=legacy` → 回旧 `core/scheduler.mjs` | 秒级（env 档位，无 schema/数据迁移） |
| 治理面出问题 | `ROUTER_GOVERNANCE=off`（完全不挂）/ `ROUTER_GOVERNANCE_MODE=monitor`（只记不拦） | 秒级 |
| 解线本身要撤 | `git revert` 本次提交（router 两处 import + 三个新文件） | 分钟级 |

## 6. 交 M5 → M6 续办结果

- `core/rpc.mjs` 传输替换 + `lib/*-main.mjs` 会话宿主接管 → 一次做，配套基线重冻双签（删模块 + 删测试）。
- 6 个 `M5-deferred` 目标按 `docs/retirement/m4-retirement.json` 的 `deferred_reason` 逐条销账。

**M6 续办（2026-11-29，结论：延后不硬退）**：两个前提（Alma 侧传输/会话宿主 + 基线重冻双签）本阶均不成立 → 未删除任何文件，改为
① 逐条量化就绪度/破坏面/前置件状态（`docs/m6-retirement.md`）；② 把「延后」写成机器可验的不变量：`retirement-scan --check` 新增
`missing-deferral`（非删除态必须登记 reviewed_at/decision/blockers/dual_sign）与 `unsigned-delete`（翻删除态必须 `dual_sign=true`）；
③ 机读清单重冻，8 个目标全部带 `deferral` 块。**本清单的 `wave/status` 未变**（口径不漂移），变的只是「延后必须留痕」。
