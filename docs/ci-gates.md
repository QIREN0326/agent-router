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
| **G7** | 契约快照门 | `node scripts/schema-snapshot.mjs --check` | 绿：10 工具 + 预留位（15 错误码 / C4 3 工具 / P3 2 工具 / P4 2 工具）diff=0 |
| **G8** | 决策对拍门 | M1 四件（权限/图/路由/标签）+ M2 五件（准入/claims/状态/会话/MCP直连）+ M3 三件（就绪/唤醒/租约）+ M4 三件（双轨派发对拍/退役清单/ P3-P4 结算预算）+ **M6 回滚总表**+ `scripts/sched-compare.mjs` + `scripts/retirement-scan.mjs --check` + `scripts/rollback-matrix.mjs --check` | M1 绿；M2 扩 9 文件；M3 扩 12 文件；**M4 扩 15 文件 + 退役清单门**；**M6 增回滚总表门（18 行 ⇄ 代码一致）**（见 `scripts/gates.mjs` G8） |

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

## 门 × 阶（M4 行）

| 门 | M4 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿（**358 / 354 / 0 / 4**；M4 新增 23 用例随件入账：双轨派发 7 + 退役清单 6 + P3-P4 10） |
| G2 | ● | 红 + 已登记原因（同 M1–M3；`VERSION`=13d8bce 是 prod `/health.head_source` 真相源，M5 切流窗口结） |
| G3 | ● | 绿（NOTICE 条目 16；P3/P4 落地列 + P5/C3/R5 降级列补齐；源 pin 行段由 H1 补入并逐条复核存在） |
| G4 | ● | 绿（`verdict=PASS p2p=322 f2p=1`；M4 新增用例**未并入**旧冻结基线——G4 判据是「基线 p2p/f2p 全过」，扩基线需双签） |
| G5 | ● | 绿（提交后复核） |
| G6 | ● | 绿（只读：`pid93744=alive · /health=200 head=13d8bce backend=pg pg=5434 · watchdog misses=0`） |
| G7 | ● | 绿（reserved=15+3+2+2；P3/P4 工具形状只进 reserved 扩展位，未转正） |
| G8 | ●（派发/退役/P3-P4） | 绿（15 文件专项 + sched-compare 差异=0 + 退役清单门：8 目标 / 死链=0 / 已解线） |

> M4 的 `G2` 仍为「红 + 已登记」：`VERSION` 是 prod 运行时真相源，改它 = 触 prod，与「M5 前零触 prod」冲突。
> 处置窗口见 `docs/version-ledger.md` §1（M5 切流时由 Operator 与新 exe 一并落位）。

## 门 × 阶（M5 行）

| 门 | M5 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿（**358 / 354 / 0 / 4**；切前切后两次跑一致） |
| G2 | ● | **绿**：M5 窗口内 `sync-version.mjs` 写 `VERSION 13d8bce → 517263d`（→ hotfix 后 `35581e8`），`--check` exit 0；与「切流成组」执行，避免 head 漂移 |
| G3 | ● | 绿（NOTICE 16 条目；ruvocal=0；三仓 pin 未漂） |
| G4 | ● | 绿（`verdict=PASS p2p=322 f2p=1`；M4/M5 新增用例未并入旧冻结基线） |
| G5 | ● | 绿（提交后 `git status --porcelain` 空、`qr/main...HEAD = 0 0`） |
| G6 | ● | 绿（只读：`pid 96900 alive · /health 200 head=35581e8 backend=pg pg=5434 · watchdog misses=0`；M5 hotfix 后 **pid 改为运行时解析**，不再硬编码 93744） |
| G7 | ● | 绿（reserved 不变，diff=0） |
| G8 | ● | 绿（15 文件专项 + sched-compare 差异=0 + 退役清单门 8 目标/死链=0） |

## 门 × 阶（M6 行 · 封版）

| 门 | M6 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿（**365 / 361 / 0 / 4**；M6 新增 7 例 = 回滚总表门单测 `core/test-rollback-matrix.mjs`） |
| G2 | ● | **绿于封版提交前（head=35581e8）**；M6 自身提交后 `VERSION`(35581e8) != 新 HEAD → **红，属已知冻结耦合**：`VERSION` 是 prod 运行时真相源，M6 授权内「`VERSION` 不动 / 零触 prod」⇒ 不能在 M6 内消红。消红 = 下一 prod 窗口由 Operator 重启（`ROUTER_EXE_HEAD` 启动时冻结，见 `docs/deployment-checklist.md` §1.1）或 F3 签字合 main 后成组写 `VERSION` |
| G3 | ● | 绿（NOTICE **终版**：16 条目「实际改动文件」列填齐、ruvocal=0 终检、三仓 pin 复核、逐字件=0） |
| G4 | ● | 绿（`verdict=PASS p2p=322 f2p=1`；M6 新用例不回灌旧基线，扩基线须双签） |
| G5 | ● | 绿（提交后复核 + 推 `qr/feat/alma-native`） |
| G6 | ● | 绿（只读：`pid 96900 · head=35581e8 · backend=pg/5434 · watchdog misses=0`；M6 全程零重启、零重指） |
| G7 | ● | 绿（tools 快照未动，diff=0） |
| G8 | ● | 绿（15 文件专项 + sched-compare 差异=0 + 退役清单门 8 目标/死链=0/**延后登记齐** + **回滚总表门 18 行与代码一致**） |

> M6 的 **G2 红是「时间戳式」红**（`VERSION` 冻结在 M5 封版 sha、HEAD 前进了 M6 提交），不是版本双源、不是 prod 异常：
> prod `/health.head` 仍为 `35581e8`、`backend=pg`、watchdog `misses=0`，且 M6 未改任何运行路径代码（只改 `docs/` + 门禁脚本 + 单测）。
> 这条耦合与 `recheck-m5.sh` 的 #2/#3/#13 同源（脚本用**当前 git HEAD** 当判据），已在 `work/ledger-2026-11-29-M6.md` §5 如实登记。

## 门 × 阶（M7 行 · 压测收口）

| 门 | M7 要求 | 状态 |
|---|---|---|
| G1 | ● | 绿（**365 / 361 / 0 / 4**；M7 压测件为独立套件 `scripts/stress-newchain.mjs`，不进 `node --test` 单元面：压测三轮 fail=0 + Evaluator 独立复跑双档 fail=0 = **5/5**） |
| G2 | ● | **红，属已知冻结耦合（同 M6）**：`VERSION`=40e9f9e（prod `/health.head_source` 运行时真相源）!= HEAD=c1d2d99 → 时间戳式红；M7 授权内「`VERSION` 不动 / 零触 prod」⇒ 不可在 M7 内消红。**消红路径沿 M6 行**：下一 prod 窗口由 Operator 重启（`ROUTER_EXE_HEAD` 启动时冻结，见 `docs/deployment-checklist.md` §1.1）或 F3 签字合 main 后成组写 `VERSION` |
| G3 | ● | 绿（NOTICE 16 条目；ruvocal=0；三仓 pin 未漂） |
| G4 | ● | 绿（`verdict=PASS p2p=322 f2p=1`；M7 新增压测用例未并入旧冻结基线，扩基线须双签） |
| G5 | ● | 绿（提交后复核 + 推 `qr/feat/alma-native`；`qr/main...HEAD=0 N` = 未合 main，等 F3 成组口径） |
| G6 | ● | 绿（只读：`pid 77420 alive · /health 200 head=40e9f9e backend=pg pg=5434 · watchdog misses=0`；M7 全程零重启、零重指） |
| G7 | ● | 绿（tools 快照未动，diff=0；`reserved=15+3+2+2` 不变） |
| G8 | ● | 绿（15 文件专项 + sched-compare 对拍差异=0 + 退役清单门 8 目标/死链=0 + 回滚总表门 18 行与代码一致） |

> M7 门禁总态：**7/8 门绿，唯一红 = G2 冻结耦合，非新破口**（Evaluator 独立复验 §6 独立实测同口径）。
> M7 的 G2 红与 M6 行**同源**：`VERSION` 冻结在 main 封版 sha `40e9f9e`，HEAD 前进到 M7 提交（`c1d2d99`），属「时间戳式」红，不是版本双源、不是 prod 异常：
> prod `/health.head` 仍为 `40e9f9e`、`backend=pg`、watchdog `misses=0`；M7 改动面为 `core/readiness.mjs` 性能 + 隔离压测套件，**版本面（`VERSION` / `scripts/sync-version.mjs`）零改动**。
> 如实登记见 `work/ledger-2026-11-29-M7-stress-closure.md` 与 Alma 工作区 `work/ledger-2026-11-29-M7-evaluator-reverify-r2.md` §6/§7。

## 为什么 G2 在 M1 记「红 + 原因」而不是硬改绿

`VERSION` 是本机 prod 进程的 head 真相源（`/health.head_source = file:...\VERSION`）。
把它改成本分支 head 会改变 prod 汇报状态 —— 与「M1 零触 prod」直接冲突。
规格里 G2 的目的是**防双源**，而本阶没有新增任何版本文件（`VERSION` 仍在 `.gitignore`）。
因此：M1 如实报红 + 登记处置窗口（M5），而不是用「改 prod 状态」的方式把门刷绿。

## 白名单签字流程（M2 起强制）

1. 门红 → 在**当阶 ledger** 写：门号、失败项、原因、影响面、临时绕行方式、恢复计划。
2. Planner 签「接受」（规格/进度侧），Evaluator 签「复验通过」（技术侧）。
3. 双签齐 → 才允许带该例外进下一阶；GX9 会逐条复查签字链。
