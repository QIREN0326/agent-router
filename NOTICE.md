# NOTICE · 第三方机制留痕主账

> 唯一主账（勿双源）：`NOTICE.md`（仓根）。文件头出处规范见 `docs/license-headers.md`，检查脚本 `scripts/license-check.mjs`（G3 门）。
> 纪律：默认**重写**（按机制语义在本仓语境重新实现）；确需逐字复制时另行声明并保留上游 copyright/permission 副本；
> 三家上游仓只读（不 vendor、不改其 git 状态）。`ruflo/src/ruvocal/**`（Apache-2.0）**整目录不读不抄不依赖**。
>
> 条目格式：`[源] 仓名 @ commit | 文件路径:行段 | 许可证 | 集成方式 | 落地阶 | 实际改动文件`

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
- [CrewVela] crewvela @ 51525c6 | verification_command 相关实现文件（M4 实作时补行段） | MIT | 重写 | M4 | 待落地（C3 宿主验收闸） |
- [CrewVela] crewvela @ 51525c6 | src-tauri/src/session_mcp.rs:21-180（run_stdio/serve_tools + message_receipts 回执分级 + 幂等投递） | MIT | 重写 | M2 | `core/session-tools.mjs`, `core/test-session-tools.mjs`, `core/test-mcp-direct.mjs`, `lib/board-server.mjs`（直连形态） — C4 单例 stdio 会话＋三级回执

### Paperclip（MIT，重写）

- [Paperclip] paperclip @ 629281b1 | server/src/modules/execution-admission/**（facts→decision + typed error codes + lockAdmissionProjects 双锁） | MIT | 重写 | M2 | `core/admission.mjs`, `core/test-admission.mjs`, `alma/skills/admission-policy/SKILL.md` — P1 双锁 checkout＋纯函数准入（15 错误码冻结于 `core/tool-contract.mjs`） |
- [Paperclip] paperclip @ 629281b1 | server/src/modules/wake-queue/domain/policy.ts（decideWakeAdmission 三态）+ application/use-cases.ts:131 起 runReleaseDrain（per-issue 队列 / requestedAt / 至多一条晋升） | MIT | 重写 | M3 | `core/wakeup.mjs`, `core/test-wakeup.mjs` — P2 唤醒三态＋延迟队列＋四层公平（四层序=自建，对拍白名单口径） |
- [Paperclip] paperclip @ 629281b1 | 结算账本与 5 步序实现（M4 实作时补行段） | MIT | 重写 | M4 | 待落地（P3，切流前置不可裁） |
- [Paperclip] paperclip @ 629281b1 | hard stop / reservation 实现（M4 实作时补行段） | MIT | 重写 | M4 | 待落地（P4，切流前置不可裁） |
- [Paperclip] paperclip @ 629281b1 | liveness / 看门狗实现（M4 实作时补行段） | MIT | 重写 | M4 | 待落地（P5，可裁） |

### Ruflo（MIT，重写；中文分词表自建）

- [Ruflo] ruflo @ 2d4180f | plugins/ruflo-mods/hooks/loop/verifier.ts + loop/taint.ts | MIT | 重写 | M1 | `core/verified-loop.mjs`, `core/test-verified-loop.mjs`, `alma/skills/verified-loop/SKILL.md` — R1 verified 回路
- [Ruflo] ruflo @ 2d4180f | plugins/ruflo-mods/hooks/guard/verdict.ts:1-48 | MIT | 重写 | M1 | `core/verdict-merge.mjs`, `core/test-verdict-merge.mjs`, `alma/skills/permission-verdict/SKILL.md` — R2 判决单调合并
- [Ruflo] ruflo @ 2d4180f | v3/@claude-flow/cli/src/mcp-tools/hooks-tools.ts:915-960 + plugins/ruflo-mods/hooks/route/route-task.ts | MIT | 重写；**分词表=自建** | M1 | `core/route-honesty.mjs`, `core/test-route-honesty.mjs`, `alma/skills/route-honesty/SKILL.md` — R3 路由诚实层
- [Ruflo] ruflo @ 2d4180f | v3/@claude-flow/claims/src/domain/types.ts + rules.ts:225-285/463-474（ClaimStatus 9 态 / steal 前置三查 / >75% 不可移动 / ADR-101 HLC） | MIT | 重写 | M2 | `core/claims9.mjs`, `core/test-claims9.mjs` — R4 Claims 9 态主干（contest/HLC 字段预留，逻辑 M3+ 补） |
- [Ruflo] ruflo @ 2d4180f | budget.json / ladderWindow 实现（M4 实作时补行段） | MIT | 重写 | M4 | 待落地（R5，可裁） |

## excluded

- [Ruflo] `ruflo/src/ruvocal/**`（Apache-2.0，自带独立 LICENSE）——**excluded：不读、不抄、不依赖、不集成**。终检（M6）用 `grep -ri ruvocal` 断言集成产物零引用；未来若需要，先由 Planner 出 ADR 增补。

## Alma 自有件（无上游派生）

- `core/state-store.mjs`（影子双写骨架 / StateStore 接缝）、`core/alma-store.mjs`（Alma 原生状态源 + 双写对拍底座）、`core/tool-contract.mjs`（契约预留位）、`scripts/schema-snapshot.mjs`（G7 快照门）、`scripts/license-check.mjs`（G3 门）、`scripts/state-compare.mjs`（影子读对拍）、`docs/**`（本仓文档）、`alma/**`（Alma 侧资产镜像）。
