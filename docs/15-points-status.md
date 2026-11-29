# 15 机制点明细卡 · 工作副本（D6）

> 规则：每阶只允许勾选**当阶实作并有测试证据**的点；「形态」列写落层（skill / tool / MCP / 执行器）。
> M1 = 小件五点（C2 / R2 / R1 / R3 / C5）。所有判定件都是**纯函数 + 单测**，不改状态格式、不改协议。

| ID | 源 | 形态 | 主序列 | 状态 | 实作（M1） | 测试 | 证据 |
|---|---|---|---|---|---|---|---|
| C2 | CrewVela | skill + tool | M1 | ✅ 已落地 | `core/plan-graph.mjs`, `alma/skills/plan-graph-invariants/SKILL.md` | `core/test-plan-graph.mjs`（6 例：3 拒绝 + 1 放行 + 单实现放行 + gate enforce/warn） | G1/G8 |
| R2 | Ruflo | skill（+ 纯函数） | M1 | ✅ 已落地 | `core/verdict-merge.mjs`, `alma/skills/permission-verdict/SKILL.md` | `core/test-verdict-merge.mjs`（5 例：四条语义 + 对拍无放宽） | G1/G8 |
| R1 | Ruflo | skill + tool | M1 | ✅ 已落地（只立门，不回灌） | `core/verified-loop.mjs`, `alma/skills/verified-loop/SKILL.md` | `core/test-verified-loop.mjs`（5 例：3 标签 + taint 信号 + 门禁 fail-closed） | G1/G8 |
| R3 | Ruflo | skill + tool | M1 | ✅ 已落地（分词表自建） | `core/route-honesty.mjs`, `alma/skills/route-honesty/SKILL.md` | `core/test-route-honesty.mjs`（4 例：matched 两态 + 三原因 + 中文命中/miss + 诚实自检） | G1/G8 |
| C5 | CrewVela | skill（+ 静态检查 tool） | M1 | ✅ 已落地 | `core/dispatch-contract.mjs`, `alma/skills/dispatch-contract/**` | `core/test-dispatch-contract.mjs`（4 例：渲染/缺槽拒发/三类缺陷/模板漂移） | G1/G8 |
| P1 | Paperclip | tool + skill | M2 | ✅ 已落地 | `core/admission.mjs`, `alma/skills/admission-policy/SKILL.md` | `core/test-admission.mjs`（15 码表驱动全覆盖 + 判定顺序 + legacy 旁路 + 双锁竞争/幂等/过期回收） | G1/G8 |
| P2 | Paperclip | skill + tool | M3 | ✅ 已落地（四层公平序=自建，对拍差异白名单=0） | `core/wakeup.mjs`, `alma/skills/scheduling/SKILL.md` | `core/test-wakeup.mjs`（三态矩阵 + 延迟到期 + coalesce 合账 + 四层公平序列 + 幂等键） | G1/G8 |
| P3 | Paperclip | 执行器 + tool | M4（不可裁） | ✅ 已落地（**选项 A：就地复用 governance Ledger**；tool 形状在 reserved 扩展位，未转正） | `core/governance.mjs#Ledger`（复用）+ `core/governance-p34.mjs#P3SettlementLedger`（5 步序投影）+ `core/tool-contract.mjs#P3_TOOL_PLACEHOLDERS` | `core/test-governance-p34.mjs`（5 步序归类/结算单/中断-裁决-闭账/映射自检） | G1/G7/G8 |
| P4 | Paperclip | 执行器 + tool | M4（不可裁） | ✅ 已落地（**选项 A：BudgetBook + reservation/guard**；monitor 默认，enforce 硬停） | `core/governance.mjs#BudgetBook/#ToolGateway`（复用）+ `core/governance-p34.mjs#P4BudgetHardstop` + `core/tool-contract.mjs#P4_TOOL_PLACEHOLDERS` | `core/test-governance-p34.mjs`（预留-提交-释放/hardstop 两档/∞ 预算/映射） | G1/G7/G8 |
| P5 | Paperclip | tool | M4（可裁） | ⬇️ **降级**（skill 规则 + 手工验收；完整实作留 M5+） | `alma/skills/watchdog-liveness/SKILL.md`（复用 `core/lease.mjs` + `InterruptController`） | 手工验收四项（`docs/deployment-checklist.md` §3-P5） | G3 |
| C1 | CrewVela | 执行器 + skill | M3 | ✅ 已落地（M4 随派发面迁移到原生执行器侧 `core/sched-native.mjs`） | `core/lease.mjs`, `alma/skills/scheduling/SKILL.md` | `core/test-lease.mjs`（生命周期/幂等防双派/stop_unverified 禁重试/fail-safe off） | G1/G8 |
| C3 | CrewVela | 执行器 + skill | M4（可裁） | ⬇️ **降级**（skill 规则 + 手工验收；宿主自动执行留 M5+） | `alma/skills/host-acceptance-gate/SKILL.md`（哈希槽沿用 C5 `previous_delivery_hash`，实作复用 `core/verified-loop.mjs`） | 手工验收四项（`docs/deployment-checklist.md` §3-C3） | G3 |
| C4 | CrewVela | MCP + 执行器 | M2 | ✅ 已落地 | `core/session-tools.mjs`, `lib/board-server.mjs`（直连形态） | `core/test-session-tools.mjs`（三级回执/单例/幂等）+ `core/test-mcp-direct.mjs`（stdio e2e 双进程全链） | G1/G8 |
| R4 | Ruflo | tool | M2 | ✅ 已落地（contest/HLC 逻辑 M3+ 补，字段已预留） | `core/claims9.mjs` | `core/test-claims9.mjs`（9 态转移图 + 非法拒绝 + 宽限 10min 两例 + 75% 保护 + contest 阻断 + HLC 单调） | G1/G8 |
| R5 | Ruflo | tool + skill + 执行器 | M4（可裁） | ⬇️ **降级**（skill 规则 + 手工验收；LEVELS/ladderWindow 留 M5+） | `alma/skills/budget-ladder/SKILL.md`（复用 `BudgetBook.topUp` + `scripts/r5_seal_probe.mjs`） | 手工验收四项（`docs/deployment-checklist.md` §3-R5，含阶梯演练四步实测） | G3 |

## M1 附带的基建（不属 15 点，但 M1 范围）

| 项 | 状态 | 文件 |
|---|---|---|
| tools.mjs schema 冻结（G7 门） | ✅ | `docs/tools-schema-snapshot.json`, `scripts/schema-snapshot.mjs`, `docs/tools-schema.md` |
| 状态存储抽象 + 影子双写骨架 | ✅（默认关闭） | `core/state-store.mjs`, `docs/state-store.md` |
| 版本账落档 | ✅ | `docs/version-ledger.md` |
| 许可证建制（NOTICE 主账 + 文件头 + G3 脚本） | ✅ | `NOTICE.md`, `docs/license-headers.md`, `scripts/license-check.mjs` |
| Alma 侧资产镜像（D14） | ✅（M1 建，M6 终） | `alma/skills/**`, `alma/mcp/board-tools.manifest.json` |
| CI 门一键跑（轨 B） | ✅ | `scripts/gates.mjs`, `docs/ci-gates.md` |
| herdr 席位退役（零 Hermes 解线） | ✅ M1 解线；模块删除待 M4（需基线重冻签字） | `docs/herdr-retirement.md`, `core/test-herdr-retirement.mjs` |
| 派发面双轨闸（M4） | ✅ 默认原生；`ROUTER_SCHED=legacy` 回旧 | `core/dispatch.mjs`, `core/sched-native.mjs`, `core/recover.mjs` |
| 退役清单冻结 + 引用图门（M4） | ✅ 8 目标两档 wave；死链=0 | `docs/retirement/m4-retirement.json`, `scripts/retirement-scan.mjs`, `docs/m4-retirement.md` |
| governance ↔ 15 点映射（M4 选项 A） | ✅ 可测断言 | `core/governance-p34.mjs#GOVERNANCE_POINT_MAP`, `docs/adr/adr-p3p4-governance-reuse.md` |
| 降级登记 + 手工验收（M4） | ✅ P5/C3/R5 | `docs/deployment-checklist.md` |

## 逐阶勾选纪律

- 勾选必须同时满足：实作文件在仓内、有对应单测且 `fail=0`、NOTICE 有条目、回滚手段已登记（§8.2）。
- 「可裁」点（P5/C3/R5）在 M4 若容量不足，只能降级为「skill 规则 + 手工验收」，且降级写入部署清单与 GX 报告。

## M6 封版记录（2026-11-29）

| 项 | 结论 | 证据 |
|---|---|---|
| 15 点落层 | **15/15**（12 落地 + 3 降级 skill：P5 / C3 / R5；P3/P4 为落地，符合 spec「P3/P4 必须落地」） | 本文件上表逐行 + `docs/m6-retirement.md` §1 |
| 退役死引用（GX3） | 集成点 **零引用**（router / provider-registry-v2 / lib/config / magpie-route 实测 0 命中） | `node scripts/retirement-scan.mjs --check`（8 目标 / 死链=0）+ `node --test core/test-herdr-retirement.mjs` |
| 退役**文件删除** | **未做**（延后）：`core/rpc.mjs`、`lib/*-main.mjs`、`lib/herdr.mjs`、`core/pane-lease.mjs` 及各自单测仍在仓内 | `docs/m6-retirement.md`（延后登记 + 双签缺失说明）；机读 `docs/retirement/m4-retirement.json` 的 `deferral` 块 |
| Alma 侧资产（D14） | **M6 终**：`alma/skills/**`（11 skill）+ `alma/mcp/board-tools.manifest.json` 入仓，标记封版 | `ls alma/**`；G3 NOTICE「Alma 自有件」段 |
| 回滚总表封版（S8/GX7） | **封版**：18 行（switch 11 / none 5 / ship 1 / revert 1），与代码双向一致（含「规格列了但本仓未实作的 5 个开关」订正） | `docs/rollback-matrix.md` + `docs/retirement/rollback-matrix.json` + `node scripts/rollback-matrix.mjs --check` |
| 文档一致性（S8） | 本阶回写：`docs/deployment-checklist.md`（§1.1 M5 真值 + §6 启动面三清单）、`docs/ci-gates.md`（M5/M6 行）、`docs/version-ledger.md`（§0 真值）、`docs/m4-retirement.md`（§6 交办指向）、`NOTICE.md`（终版） | 各文件 `git diff` |
