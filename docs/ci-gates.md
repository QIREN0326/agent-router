# CI 门（轨 B · spec §6）本仓落地

> 一键跑：`node scripts/gates.mjs`（G1–G8 逐门给结论；`--json` 机器可读；G1 约 1 分钟）。
> 纪律：**门红即停阶**，不得把门降级为 warn；例外只能走白名单签字（写入当阶 ledger，Evaluator 复验）。

| 门 | 名称 | 本仓命令/判据 | M1 实测 |
|---|---|---|---|
| **G1** | 测试门 | `node --test`，`fail=0`；用例数变化落账 | 256 / 252 / **0** / 4 |
| **G2** | 版本单源门 | `node scripts/sync-version.mjs --check` | **红（已知）**：`VERSION`=13d8bce 是 prod 运行时真相源，M1 不写；M5 窗口内随切流处理（见 `docs/version-ledger.md` §1） |
| **G3** | 许可证门 | `node scripts/license-check.mjs` | 绿：NOTICE 15 点条目齐、派生件双向对齐、ruvocal=0、三仓干净 |
| **G4** | acceptance-gate | `node scripts/acceptance-gate.mjs --report <TAP 报告> --baseline scripts/acceptance-baseline.json` | M2 重冻绿：p2p=307 / f2p=1 / tests=320（**双签重冻** 2026-11-29：总控拍板 + Evaluator 复验，理由=M1 后新增 65 用例超出旧冻结面；此后每阶如需重冻同样走双签） |
| **G5** | 仓库纪律门 | `git status --porcelain`；`git rev-list --left-right --count qr/main...HEAD` | 提交前工作区有改动（属预期）；提交后干净，与 qr 同步 |
| **G6** | prod 只读观测门 | `GET 127.0.0.1:3931/health`；进程 93744；`logs/router-prod-watchdog.state.json` | 绿：200 / pid 93744 / misses=0（只读） |
| **G7** | 契约快照门 | `node scripts/schema-snapshot.mjs --check` | 绿：10 工具 + 预留位（15 错误码 / 3 工具）diff=0 |
| **G8** | 决策对拍门 | M1 四件（权限/图/路由/标签）+ M2 起加：`core/test-admission.mjs`（15 码表驱动）`core/test-claims9.mjs`（状态机）`core/test-alma-store.mjs`（状态对拍 diff=0）`core/test-session-tools.mjs` `core/test-mcp-direct.mjs` | M1 绿；M2 口径扩为 9 文件（见 scripts/gates.mjs G8） |

## 门 × 阶（M1 行）

| 门 | M1 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿 |
| G2 | ● | 红 + 已登记原因（见上） |
| G3 | ● | 绿 |
| G4 | ● | 绿 |
| G5 | ● | 绿（提交后复核） |
| G6 | ● | 绿（只读） |
| G7 | ● | 绿 |
| G8 | ●（权限） | 绿 |

## 门 × 阶（M2 行）

| 门 | M2 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿（320/316/0/4，新增 21 用例随 M2 件入账） |
| G2 | ● | 红 + 已登记原因（同 M1；M5 切流窗口结） |
| G3 | ● | 绿（NOTICE 16 条目；P1/R4/C4 条目补齐） |
| G4 | ● | 绿（双签重冻，见上） |
| G5 | ● | 绿（提交后复核） |
| G6 | ● | 绿（只读） |
| G7 | ● | 绿（tools.mjs 未动，预留位不变） |
| G8 | ●（准入） | 绿（9 文件专项，含 15 码表驱动与对拍 diff=0） |

## 门 × 阶（M3 行）

| 门 | M3 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿（新增 15 用例随 M3 件入账；test-fake-agents e2e 保持全绿） |
| G2 | ● | 红 + 已登记原因（同 M1/M2；M5 切流窗口结） |
| G3 | ● | 绿（P2/C1 条目补齐） |
| G4 | ● | 绿（M2 双签重冻基线；M3 新用例并入 F1 再冻口径见 ledger） |
| G5 | ● | 绿（提交后复核） |
| G6 | ● | 绿（只读） |
| G7 | ● | 绿（预留位不变） |
| G8 | ●（调度） | 绿（12 文件专项 + `scripts/sched-compare.mjs` 对拍差异=0） |

## 为什么 G2 在 M1 记「红 + 原因」而不是硬改绿

`VERSION` 是本机 prod 进程的 head 真相源（`/health.head_source = file:...\VERSION`）。
把它改成本分支 head 会改变 prod 汇报状态 —— 与「M1 零触 prod」直接冲突。
规格里 G2 的目的是**防双源**，而本阶没有新增任何版本文件（`VERSION` 仍在 `.gitignore`）。
因此：M1 如实报红 + 登记处置窗口（M5），而不是用「改 prod 状态」的方式把门刷绿。

## 白名单签字流程（M2 起强制）

1. 门红 → 在**当阶 ledger** 写：门号、失败项、原因、影响面、临时绕行方式、恢复计划。
2. Planner 签「接受」（规格/进度侧），Evaluator 签「复验通过」（技术侧）。
3. 双签齐 → 才允许带该例外进下一阶；GX9 会逐条复查签字链。
