# M5-deferred 退役波次续办（M6 评估 · 结论：**延后，不硬退**）

> 机读真相：`docs/retirement/m4-retirement.json`（`node scripts/retirement-scan.mjs --write` 生成，`--check` 验门）。
> 本文件是 M6 对「M5-deferred 波次」的**续办评估与延后登记**，不是删除记录——**M6 没有删除任何一个文件**。
> 红线：零触 prod、`VERSION` 不动、每步 fail=0、删模块必须可回滚。

## 0. 结论（先看这行）

| 问题 | 结论 |
|---|---|
| M6 能否把 `core/rpc.mjs` + `lib/*-main.mjs` 退役掉？ | **不能**。退役前提是「Alma 侧传输/会话宿主先落地」+「基线重冻双签」，两者本阶都不成立（见 §3）。 |
| M6 能否把 `core/scheduler.mjs` / `core/main-agent-loop.mjs` 物理删除？ | **不能**。删除会同时删掉 G4 冻结基线里的用例（scheduler 2 条 / 训练基线 p2p 322 条），必须重冻基线 = 双签（spec §6.1）。 |
| M6 实际做了什么？ | ① 把 8 个目标的**就绪度、破坏面、前置件状态、双签需求**逐条量化落档；② 把「延后」写成**机器可验**的不变量（`retirement-scan --check` 新增 deferral / dual_sign 两类断言）；③ 机读清单重冻（`deferral` 块入 manifest）。 |
| 有没有「假装退役」？ | 没有。文件全在、单测全绿、运行路径未变；`retirement-scan --check` 的 `missing-target` 规则禁止用删文件装退役。 |

## 1. 8 个目标的现状（实测引用面）

| id | 路径 | wave | status | 静态 importers（实测） | 动态 | 若现在删会破坏什么 |
|---|---|---|---|---|---|---|
| scheduler | `core/scheduler.mjs` | S3 | de-wired | `core/test-readiness.mjs`、`core/test-sched-native.mjs`、`core/test.mjs`、`scripts/sched-compare.mjs` | `core/dispatch.mjs`（`ROUTER_SCHED=legacy`） | `ROUTER_SCHED=legacy` 一键回退失效；G8 `sched-compare` 对拍失去旧侧；G4 基线内 scheduler 用例消失 |
| main-agent-loop | `core/main-agent-loop.mjs` | S3 | de-wired | `core/test-main-agent-loop.mjs`、`core/test-sched-native.mjs` | — | 崩溃重放旧语义的对照用例消失（新件 `core/recover.mjs` 已在位，故**无功能**破坏，仅基线面） |
| rpc | `core/rpc.mjs` | M5-deferred | in-runtime | `router.mjs`（`startRpcServer`）、`core/test.mjs` | — | **当场断掉工具面传输**：board MCP 默认形态（`ROUTER_MCP_DIRECT` 未设）走 `/rpc`；面板/ops/e2e 全依赖 |
| claude-main | `lib/claude-main.mjs` | M5-deferred | in-runtime | `router.mjs`（`MainSession`） | — | 主代理会话宿主缺失 → `--main` 类会话无实现 |
| oneshot-main | `lib/oneshot-main.mjs` | M5-deferred | in-runtime | `router.mjs`（`OneShotMainSession`） | — | 同上 |
| acp-main | `lib/acp-main.mjs` | M5-deferred | in-runtime | `router.mjs`（`AcpMainSession`） | — | 同上 |
| agy-main | `lib/agy-main.mjs` | M5-deferred | in-runtime | `router.mjs`（`AgyMainSession`） | — | 同上 |
| zcode-app-server | `lib/zcode-app-server.mjs` | M5-deferred | in-runtime | `router.mjs`（`ZcodeAppServerSession`） | — | 同上 |

## 2. 前置件状态（退役的「先决条件」逐条对账）

| 前置件 | 退役对象 | 本仓状态 | 判定 |
|---|---|---|---|
| Alma 侧工具面传输（替代 `/rpc`） | `core/rpc.mjs` | **半成**：`ROUTER_MCP_DIRECT=1` 直连形态已实作（`lib/board-server.mjs` 直连 `core/alma-store.mjs`），但**默认仍是 RPC 形态**，且 router 侧 `/rpc` 端点无替代 | ✖ 未达「可作默认」 |
| Alma 侧主代理会话宿主 | `lib/*-main.mjs` | **不在本仓**：会话宿主由 Alma 应用侧承载，本仓无接管件，router 仍是唯一宿主 | ✖ 不存在 |
| 会话/线程承载（S-MAIN 循环） | `core/main-agent-loop.mjs` | ✅ 已在位：崩溃重放迁 `core/recover.mjs`，循环由 `alma/skills/scheduling/SKILL.md` 规则承载 | ✅ 已满足（仅剩基线面） |
| 派发判定替代 | `core/scheduler.mjs` | ✅ 已在位：`core/readiness.mjs` + `core/sched-native.mjs`，双轨对拍差异=0 | ✅ 已满足（仅剩「回退件是否保留」的决策） |
| G4 基线重冻签字 | 全部（凡删测试者） | ✖ **无双签**（spec §6.1：Planner 接受 + Evaluator 复验；本冻结 p2p=322 / f2p=1） | ✖ 阻断 |

## 3. 双签需求（谁签什么、缺了会怎样）

| 动作 | 需要谁签 | 依据 | 本阶状态 |
|---|---|---|---|
| 删任一测试文件（必然发生） | Planner（接受范围） + Evaluator（复验通过） | spec §6.1 / `docs/ci-gates.md` 白名单签字流程 | **未签** → 不做 |
| 重冻 `scripts/acceptance-baseline.json` | 同上（双签）+ 落账当阶 ledger | `scripts/acceptance-gate.mjs --freeze` 要求报告 fail=0 且 f2p 命中唯一 | **未做** |
| 删运行路径模块（`rpc` / `*-main`） | 双签 + 「Alma 侧替代件已落到默认路径」证据 | `docs/m4-retirement.md` §3 读法二 | **不成立** |

> 本阶身份只有 Developer **一人**：自签不构成双签（`docs/ci-gates.md`「白名单签字流程」要求 Planner + Evaluator 两个不同角色）。故按「无双签 → 登记延后，不硬退」执行。

## 4. 机器可验的「不硬退」不变量（本阶新增）

`scripts/retirement-scan.mjs --check` 现在强制两条新规则（此前只有「不许删文件装退役」）：

1. **`missing-deferral`**：任何目标只要 `status !== 'deleted'`，就必须在清单里带 `deferral` 块（`reviewed_at` / `decision` / `blockers` / `dual_sign`）。→ 不许「静默保留」。
2. **`unsigned-delete`**：任何目标一旦 `status === 'deleted'`，`deferral.dual_sign` 必须为 `true`。→ 没有双签就**无法**把状态翻成删除态（门会红）。

这两条把「延后」从一句口头承诺变成门的断言；下次谁要真删，必须先补双签证据再改清单，否则 `--check` 直接红。

## 5. herdr 适配器（同因延后，一并登记）

`docs/herdr-retirement.md` §4 计划「M4 一次性删 `lib/herdr.mjs` + `core/pane-lease.mjs` + 两个测试」，实测 **M4 未执行**（两模块与两测试仍在仓内，`core/test-herdr-retirement.mjs` 的「反作弊」用例正是断言它们仍在）。

| 目标 | 现状 | 阻断原因 | 处置 |
|---|---|---|---|
| `lib/herdr.mjs` | 仍在仓内，**零生产 import**（`core/test-herdr.mjs` 只测自己） | 删除 → 删 10 条 herdr 基线用例 → 需重冻双签 | 登记延后（与 §3 同因） |
| `core/pane-lease.mjs` | 仍在仓内，零生产 import（`core/test-pane-lease.mjs` 只测自己） | 同上（18 条 pane 基线用例） | 登记延后 |

**注意**：GX3「退役死引用 grep=0」在本仓的口径是**集成点**零引用（router / provider-registry-v2 / config / magpie-route 均已解线，实测零命中），不是「文件已删」。两者在 M6 未合并成一个结论，不能互相冒充。

## 6. 下一波次（可直接执行的操作单）

前置：Planner + Evaluator 双签到位（缺一不可）。

1. `ROUTER_MCP_DIRECT=1` 转默认 + router `/rpc` 端点下线预案（含面板/ops/e2e 全链复跑）→ 再删 `core/rpc.mjs`。
2. 落 Alma 侧会话宿主接管件（本仓外），`--main` 类会话改走 Alma → 再删 `lib/{claude,oneshot,acp,agy}-main.mjs` + `lib/zcode-app-server.mjs`。
3. 三件同窗口：删模块 → 删测试 → `node scripts/acceptance-gate.mjs --freeze <新报告>` 重冻 → 双签入 ledger。
4. `node scripts/retirement-scan.mjs --write`（清单翻 `deleted` + `dual_sign: true`）→ `--check` 绿 → `docs/m4-retirement.md` / 本文件同窗回写。
5. herdr 两模块与两测试随同一波次处理（同一次重冻，省一次签字）。

回滚：以上全部是「删除」，回滚 = `git revert` 该波次提交序列（分钟级），`l20` exe 在位不受影响。

## 7. 复验

```bash
node scripts/retirement-scan.mjs --check      # 8 目标 / 死链=0 / deferral 齐 / dual_sign 规则生效
node scripts/retirement-scan.mjs --check --json
node --test core/test-dispatch-retirement.mjs # 6 例：解线 + 反作弊（不许删文件装退役 / 门能抓出回退）
```
