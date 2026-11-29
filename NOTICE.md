# NOTICE · 第三方机制留痕主账（**M6 终版 · 已封版 2026-11-29**）

> 唯一主账（勿双源）：`NOTICE.md`（仓根）。文件头出处规范见 `docs/license-headers.md`，检查脚本 `scripts/license-check.mjs`（G3 门）。
> 纪律：默认**重写**（按机制语义在本仓语境重新实现）；确需逐字复制时另行声明并保留上游 copyright/permission 副本；
> 三家上游仓只读（不 vendor、不改其 git 状态）。`ruflo/src/ruvocal/**`（Apache-2.0）**整目录不读不抄不依赖**。
>
> 条目格式：`[源] 仓名 @ commit | 文件路径:行段 | 许可证 | 集成方式 | 落地阶 | 实际改动文件`
>
> **封版口径**：16 条 = 15 机制点各 1 条（C1–C5 / P1–P5 / R1–R5，一对一，无遗漏无双计）+ 1 条 ruvocal `excluded` 声明。
> 「实际改动文件」列已于 M6 全部填齐（M1–M4 随件补入，M6 终检复核）；终检结论见文末 §M6 终检。

## 机制源 pin（M1 落档，§0.2）

| 源 | 仓 | pin | 许可证 | 集成落向 |
|---|---|---|---|---|
| CrewVela | `D:/HermesData/external/crewvela` | `51525c6` | MIT（Copyright (c) 2026 CrewVela contributors） | 执行器层 C1/C3、skill 层 C2/C5、MCP 层 C4 |
| Paperclip | `D:/HermesData/external/paperclip` | `629281b1` | MIT（Copyright (c) 2025 Paperclip AI） | 裁决层 P1/P2/P5、事实层 P3/P4/R4 |
| Ruflo | `D:/HermesData/external/ruflo` | `2d4180f`（`package.json` 实测 3.80.12，以实测为准） | MIT（Copyright (c) 2024-2026 ruvnet） | 路由/记忆/成本/门禁 R1–R5 |

## 15 机制点条目

### CrewVela（MIT，重写）

- [CrewVela] crewvela @ 51525c6 | src-tauri/src/multi_agent/plan_validation.rs:23-120 | MIT | 重写 | M1 | `core/plan-graph.mjs`, `core/test-plan-graph.mjs`, `alma/skills/plan-graph-invariants/SKILL.md` — C2 计划图不变量
- [CrewVela] crewvela @ 51525c6 | plan_validation.rs:23-120 + 派单任务书构造处 | MIT | 重写 | M1 | `core/dispatch-contract.mjs`, `core/test-dispatch-contract.mjs`, `alma/skills/dispatch-contract/**` — C5 派单 prompt 契约模板
- [CrewVela] crewvela @ 51525c6 | store.rs:1036-2108 / executor.rs:2207 | MIT | 重写 | M3 | `core/lease.mjs`, `core/test-lease.mjs` — C1 租约心跳＋过期回收＋幂等占位＋stop_unverified 禁重试
- [CrewVela] crewvela @ 51525c6 | src-tauri/src/multi_agent/executor.rs:3246-3331（verify_task_acceptance 宿主执行 + 空命令=未验证）+ executor.rs:3324-3350（零测试判失败启发式）+ executor.rs:3104-3130（verification_process 命令构造）+ executor.rs:3970-3990（交付哈希/开发测试写入审查 prompt）+ managed_delivery.rs:412-440（托管白名单 argv）+ managed_delivery.rs:640-750（计划一致性/回执一致/入口入库/宿主复跑） | MIT | 重写 | M4 | `alma/skills/host-acceptance-gate/SKILL.md`（C3 降级档=skill 规则＋手工验收）+ 实作面复用 `core/verified-loop.mjs`（R1 只看退出码）与 `core/dispatch-contract.mjs` 的 `previous_delivery_hash` 槽；宿主自动执行（verify_task_acceptance）留 M5+ |
- [CrewVela] crewvela @ 51525c6 | src-tauri/src/session_mcp.rs:21-180（run_stdio/serve_tools + message_receipts 回执分级 + 幂等投递） | MIT | 重写 | M2 | `core/session-tools.mjs`, `core/test-session-tools.mjs`, `core/test-mcp-direct.mjs`, `lib/board-server.mjs`（直连形态） — C4 单例 stdio 会话＋三级回执

### Paperclip（MIT，重写）

- [Paperclip] paperclip @ 629281b1 | server/src/modules/execution-admission/**（facts→decision + typed error codes + lockAdmissionProjects 双锁） | MIT | 重写 | M2 | `core/admission.mjs`, `core/test-admission.mjs`, `alma/skills/admission-policy/SKILL.md` — P1 双锁 checkout＋纯函数准入（15 错误码冻结于 `core/tool-contract.mjs`） |
- [Paperclip] paperclip @ 629281b1 | server/src/modules/wake-queue/domain/policy.ts（decideWakeAdmission 三态）+ application/use-cases.ts:131 起 runReleaseDrain（per-issue 队列 / requestedAt / 至多一条晋升） | MIT | 重写 | M3 | `core/wakeup.mjs`, `core/test-wakeup.mjs` — P2 唤醒三态＋延迟队列＋四层公平（四层序=自建，对拍白名单口径） |
- [Paperclip] paperclip @ 629281b1 | packages/adapter-utils/src/acpx-engine/settlement-sequence.ts:132-170（一次性认领 + 纯复用判定 + 固定 5 步序 + release_staging_lease 在 finally）/ :112-129（decideReuse）/ :193-204（终值报告）+ run-resource-ledger.ts:42-137（open→sealed→consumed 三态 + 一次性 takeForSettlement）+ run-contracts.ts:39-52（6 资源闭集 + disposition）+ doc/acp-run-lifecycle.md:24-99（结果重放晚于结算 + 租约晚于结果） | MIT | 重写 | M4 | `core/governance.mjs`（Ledger，**就地复用**）+ `core/governance-p34.mjs`（P3SettlementLedger：结算 5 步序投影）+ `core/test-governance-p34.mjs`；选项 A（ADR `docs/adr/adr-p3p4-governance-reuse.md`）：本仓 5 步序是**记账域**投影，与上游**资源域** 5 步序（end_session/settle_reuse/stop_transport/sync_back/release_staging_lease）尚未合并 → M5+ 加固 |
- [Paperclip] paperclip @ 629281b1 | server/src/services/budgets.ts:256-264（hardStopReached/policyBlocks）+ :531-600（createIncidentIfNeeded 去重 + budget_override_required 审批）+ :357-419（pauseScopeForBudget / pauseAndCancelScopeForBudget 的 enforcementVersion 单调折叠）+ :805-836（evaluateAdmission）+ :1157-1216（withCurrentBudgetEnforcement 围栏 + deliverBudgetEnforcement at-least-once）+ budget-reservations.ts:32-78（最终派发闸复核）/ :92-190（reserveRunBudget：company+project SHARE → agent SHARE → run FOR UPDATE → 容量 → 零额行 fence，READ COMMITTED）+ budget-admission-controls.ts:8-16 + budget-resume-continuation.ts:35,70-155（两趟 onConflictDoNothing 落 claim）/ :156-168（CAS setClaim）/ :184-203（60s 苍白回收）/ :215-330（幂等键 budget-resume:<runId> exactly-once）+ packages/db/src/schema/budget_policies.ts:5-30 + budget_incidents.ts:8-42 + budget_resume_claims.ts + migrations/0451_budget_resume_claims.sql:1-18 | MIT | 重写 | M4 | `core/governance.mjs`（BudgetBook + ToolGateway.authorize + InterruptController，**就地复用**）+ `core/governance-p34.mjs`（P4BudgetHardstop：reservation/guard）+ `core/test-governance-p34.mjs`；选项 A：guard≈hardStopReached、reserve/commit≈reserveRunBudget「先占后扣」，但**不含** company/project/agent 分层 SHARE 与 run FOR UPDATE 行锁（单进程 Map）→ M5+ 多进程加固 |
- [Paperclip] paperclip @ 629281b1 | server/src/routes/liveness.ts:5-19 + ready.ts:5-17（无鉴权/无 SQL/无 provider I/O 的探针）+ server/src/modules/active-run-watchdog/domain/policy.ts:24-92（静默起点优先级 / 四级判定 / 抑制固定优先级 / 同 run 终态证据）+ application/use-cases.ts:34-330（扫描判定顺序）+ adapters/deadline-work.ts:12-62（deadline 而非轮询）+ services/recovery/service.ts:251-253（5m/15m/30m 阈值）+ server/src/services/task-watchdogs.ts:314-379（stableStopFingerprint + 收缩判定）/ :538-547（already_reviewed 指纹幂等）/ :1337-1390（回写幂等 + fingerprint_reviewed 活动）+ doc/acp-run-lifecycle.md:101-109（per-phase run-log 证据面） | MIT | 重写 | M4 | `alma/skills/watchdog-liveness/SKILL.md`（P5 降级档=skill 规则＋手工验收）+ 复用 `core/lease.mjs`（心跳/过期，M3）与 `core/governance.mjs#InterruptController`（中断现场）；上游 active-run-watchdog 四级判定与 liveness/ready 探针未实作，完整重实现留 M5+。注：v3「三看门狗」为概括，实源=active-run silence watch ＋ task watchdog ＋ liveness/ready+run-log 证据面，本条目按实源记，不虚构第三只狗 |

### Ruflo（MIT，重写；中文分词表自建）

- [Ruflo] ruflo @ 2d4180f | plugins/ruflo-mods/hooks/loop/verifier.ts + loop/taint.ts | MIT | 重写 | M1 | `core/verified-loop.mjs`, `core/test-verified-loop.mjs`, `alma/skills/verified-loop/SKILL.md` — R1 verified 回路
- [Ruflo] ruflo @ 2d4180f | plugins/ruflo-mods/hooks/guard/verdict.ts:1-48 | MIT | 重写 | M1 | `core/verdict-merge.mjs`, `core/test-verdict-merge.mjs`, `alma/skills/permission-verdict/SKILL.md` — R2 判决单调合并
- [Ruflo] ruflo @ 2d4180f | v3/@claude-flow/cli/src/mcp-tools/hooks-tools.ts:915-960 + plugins/ruflo-mods/hooks/route/route-task.ts | MIT | 重写；**分词表=自建** | M1 | `core/route-honesty.mjs`, `core/test-route-honesty.mjs`, `alma/skills/route-honesty/SKILL.md` — R3 路由诚实层
- [Ruflo] ruflo @ 2d4180f | v3/@claude-flow/claims/src/domain/types.ts + rules.ts:225-285/463-474（ClaimStatus 9 态 / steal 前置三查 / >75% 不可移动 / ADR-101 HLC） | MIT | 重写 | M2 | `core/claims9.mjs`, `core/test-claims9.mjs` — R4 Claims 9 态主干（contest/HLC 字段预留，逻辑 M3+ 补） |
- [Ruflo] ruflo @ 2d4180f | plugins/ruflo-mods/hooks/cost/index.ts:37-100（每测 stat/仅变动 read + 升阶才播报 + spawn 处 deny）+ hooks/cost/budget.ts:8-24（LEVELS 1.0/0.9/0.75/0.5 与 isRaised 只升阶）+ hooks/cost/file.ts:13-83（mod 副本：validateBudget/parseBudget/ladderWindow）+ v3/@claude-flow/cli/src/cost/budget-file.ts:14-126（BUDGET_PATH/MAX_WINDOWS 8/MAX_USD/PERIOD 语法/readBudget 三态/ladderWindow 最小 usd 同额短周期/budgetFromFlags/writeBudget 原子写）+ v3/docs/adr/ADR-508-cost-ladder-gateway-budgets.md（§2.1 单一预算文件、§5 已知缺口：越轮延迟、budget.json 项目可写、拒绝只报一次） | MIT | 重写 | M4 | `alma/skills/budget-ladder/SKILL.md`（R5 降级档=skill 规则＋手工验收）+ 复用 `core/governance.mjs#BudgetBook.topUp`（阶梯补额原语）与 `scripts/r5_seal_probe.mjs`（终封探针）；LEVELS 1.0/0.9/0.75/0.5 与 ladderWindow 未实作，完整重实现留 M5+ |

## excluded

- [Ruflo] `ruflo/src/ruvocal/**`（Apache-2.0，自带独立 LICENSE）——**excluded：不读、不抄、不依赖、不集成**。终检（M6）用 `grep -ri ruvocal` 断言集成产物零引用；未来若需要，先由 Planner 出 ADR 增补。

## Alma 自有件（无上游派生）

- `core/state-store.mjs`（影子双写骨架 / StateStore 接缝）、`core/alma-store.mjs`（Alma 原生状态源 + 双写对拍底座）、`core/tool-contract.mjs`（契约预留位）、`scripts/schema-snapshot.mjs`（G7 快照门）、`scripts/license-check.mjs`（G3 门）、`scripts/state-compare.mjs`（影子读对拍）、`docs/**`（本仓文档）、`alma/**`（Alma 侧资产镜像）。

## M6 终检（封版实证 · 2026-11-29）

| # | 判据 | 命令 | 实测 |
|---|---|---|---|
| 1 | 主账唯一（无双源） | `ls docs/notices.md docs/NOTICE.md` | 两处均不存在 → 单源成立 |
| 2 | 15 机制点条目齐（一对一） | `node scripts/license-check.mjs` | `NOTICE 条目=16`（15 点 + 1 excluded），C1–C5 / P1–P5 / R1–R5 **各 1 条** |
| 3 | 「实际改动文件」列填齐 | 同上 + 人工核对 16 条 | 16/16 均列出落地文件（含 M4 降级档的 skill 落点） |
| 4 | 派生件双向对齐 | `node scripts/license-check.mjs --json` | `derived=11`，逐个能在本账找到（含 `docs/license-headers.md` 规则件） |
| 5 | **ruvocal 零引用（终检）** | `node scripts/license-check.mjs --json` | `ruvocal.hits = []`（规则陈述文件豁免 4 个 + 机械清单 1 个，口径见 `scripts/license-check.mjs#RULE_FILES/MECHANICAL_FILES`） |
| 6 | 逐字复制件核对 | 人工核 16 条「集成方式」列 | **逐字件 = 0**（15 点全部 `重写`，无需归档上游 copyright 副本；R3 分词表另注明**自建**） |
| 7 | 三家上游仓只读复核 | `node scripts/license-check.mjs --json` | crewvela `51525c6` / paperclip `629281b1` / ruflo `2d4180f`，**head==pin 且 dirty=false** |
| 8 | 许可证 | 本账 §机制源 pin | 三家均 MIT；无 Apache 来源（ruvocal 已 excluded） |

**增补流程（未来若需）**：新增派生件 → 同一次提交内补本账条目（含行段与落地阶）；引入新上游 → 先由 Planner 出 ADR/spec 增补，再动本账；
`ruvocal` 若被需要，须先出 ADR（spec 附则），在此之前任何出现的引用都由 G3 直接判红。
