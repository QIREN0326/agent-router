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
| P3 | Paperclip | 执行器 + tool | M4（不可裁） | ⬜ 待落地 | — | — | — |
| P4 | Paperclip | 执行器 + tool | M4（不可裁） | ⬜ 待落地 | — | — | — |
| P5 | Paperclip | tool | M4（可裁） | ⬜ 待落地 | — | — | — |
| C1 | CrewVela | 执行器 + skill | M3 | ✅ 已落地（挂 router.mjs 侧，M4 随瘦身迁移） | `core/lease.mjs`, `alma/skills/scheduling/SKILL.md` | `core/test-lease.mjs`（生命周期/幂等防双派/stop_unverified 禁重试/fail-safe off） | G1/G8 |
| C3 | CrewVela | 执行器 + skill | M4（可裁） | ⬜ 待落地（哈希槽已预留） | C5 模板 `previous_delivery_hash` | — | — |
| C4 | CrewVela | MCP + 执行器 | M2 | ✅ 已落地 | `core/session-tools.mjs`, `lib/board-server.mjs`（直连形态） | `core/test-session-tools.mjs`（三级回执/单例/幂等）+ `core/test-mcp-direct.mjs`（stdio e2e 双进程全链） | G1/G8 |
| R4 | Ruflo | tool | M2 | ✅ 已落地（contest/HLC 逻辑 M3+ 补，字段已预留） | `core/claims9.mjs` | `core/test-claims9.mjs`（9 态转移图 + 非法拒绝 + 宽限 10min 两例 + 75% 保护 + contest 阻断 + HLC 单调） | G1/G8 |
| R5 | Ruflo | tool + skill + 执行器 | M4（可裁） | ⬜ 待落地 | — | — | — |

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

## 逐阶勾选纪律

- 勾选必须同时满足：实作文件在仓内、有对应单测且 `fail=0`、NOTICE 有条目、回滚手段已登记（§8.2）。
- 「可裁」点（P5/C3/R5）在 M4 若容量不足，只能降级为「skill 规则 + 手工验收」，且降级写入部署清单与 GX 报告。
