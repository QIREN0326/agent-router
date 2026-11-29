# 部署清单（M4）· 降级登记 · 手工验收记录

> 纪律：**降级必须写进本清单**（计划 §2 裁决）——凡「可裁点走 skill 规则 + 手工验收」的，逐条登记落点、验收方式、责任人、M5 交办。
> 红线：M5 前零触 prod（`dist/router.exe` 不覆盖、pid 93744 / PG / watchdog 只读）、不碰 secrets、`VERSION` 不动。

## 1. 部署面（M4 交付形态）

| 项 | M4 状态 | 说明 |
|---|---|---|
| 派发面 | 原生默认（`ROUTER_SCHED=alma`） | 新增 `core/sched-native.mjs` + `core/dispatch.mjs`；旧 `core/scheduler.mjs` 留作 `legacy` 回退 |
| 崩溃重放 | 原生（`core/recover.mjs`） | 仅 `--resume` + `ROUTER_RECOVER=replay` 时启用 |
| P3 结算账本 | 已挂（monitor 默认） | `core/governance.mjs#Ledger` 就地复用；`ROUTER_GOVERNANCE=off` 可整体摘除 |
| P4 预算 hardstop | 已挂（monitor 默认） | `BudgetBook` + `reservation`；`ROUTER_GOVERNANCE_MODE=enforce` 才硬停 |
| prod exe | **新 exe 已就绪、未切流**（`dist/router.exe` 零改动） | S7a 已由 Operator 打包 `dist/router-m4.exe`（sha16 `64f233683a72b67e` · 94138368 B · `/health` 200 零桩自检过）；M5 窗口才切流，见 §5 |
| `VERSION` | **未改**（13d8bce） | G2 红 + 已登记，M5 切流窗口由 Operator 结 |

## 2. 降级登记（P5 / C3 / R5）

| 点 | 降级形态 | 规则落点 | 实作复用件 | 验收 | 责任人 | M5 交办 |
|---|---|---|---|---|---|---|
| **P5** 看门狗 / liveness | skill 规则 + 手工验收（不新增 tool/执行器） | `alma/skills/watchdog-liveness/SKILL.md` | `core/lease.mjs`（心跳/过期，M3）、`core/governance.mjs#InterruptController` | §3-P5 四项 | Developer（规则）/ Operator（prod 只读观测） | 补 `active-run-watchdog` 四级判定 + liveness/ready 探针 |
| **C3** 宿主验收闸 | skill 规则 + 手工验收（不新增执行器） | `alma/skills/host-acceptance-gate/SKILL.md` | `core/verified-loop.mjs`（R1）、`core/dispatch-contract.mjs` 的 `previous_delivery_hash` 槽 | §3-C3 四项 | Developer | 实作 `verify_task_acceptance` 等价执行器（空命令=未验证 / 零测试判失败 / 交付哈希） |
| **R5** 预算阶梯 / 终封 | skill 规则 + 手工验收（不新增 tool/执行器） | `alma/skills/budget-ladder/SKILL.md` | `core/governance.mjs#BudgetBook.topUp`、`scripts/r5_seal_probe.mjs` | §3-R5 四项 | Developer | 实作 `LEVELS` 升阶 + `ladderWindow` 滑窗 |

> 三点的上游行段 pin 已由 H1（Researcher）补入 `NOTICE.md`；本表只登记「落地/降级」口径，不改源 pin。

## 3. 手工验收记录（M4 实测，可复跑）

### P5（liveness / 看门狗）

| # | 项 | 命令 / 取法 | 实测 | 结论 |
|---|---|---|---|---|
| 1 | 租约心跳三支 | `node --test core/test-lease.mjs core/test-governance.mjs` | tests **18** / pass **18** / fail **0** | ✅ |
| 2 | prod `/health`（只读） | `curl -s 127.0.0.1:3931/health` | `ok:true · pid 93744 · backend pg · pg_target 127.0.0.1:5434 · head 13d8bce` | ✅ |
| 3 | watchdog 状态（只读） | `logs/router-prod-watchdog.state.json` | `misses=0 · lastStatus=up` | ✅ |
| 4 | 过期回收候选口径 | `core/test-lease.mjs`（过期回收用例）+ `core/readiness.mjs#recoverableTasks` | 用例 pass；候选 = `in_progress` 且无活跃执行 | ✅ |

### C3（宿主验收闸）

| # | 项 | 值 | 结论 |
|---|---|---|---|
| 1 | 本阶交付的 `verification_command` | `node --test core/test-governance-p34.mjs` | ✅ 已在宿主侧亲自复跑 |
| 2 | 该命令复跑退出码 | **0**（10 例 / 10 pass） | ✅ 与报告一致 |
| 3 | `delivery_hash`（工作树口径） | `e10655c8021ad592`（`git diff HEAD --name-status` + `git status --porcelain` 的 sha256 前 16 位） | ✅ 非空且随本轮改动变化 |
| 4 | 续派哈希前进 | 无续派轮（本阶单轮交付），槽 `previous_delivery_hash` 为空 = 首轮 | ✅ |

### R5（预算阶梯 / 终封）

| # | 项 | 命令 / 值 | 实测 | 结论 |
|---|---|---|---|---|
| 1 | 补额原语 | `node --test core/test-governance.mjs` | 含 `topUp 解除 HALTED` 一例，pass | ✅ |
| 2 | P4 reservation/hardstop | `node --test core/test-governance-p34.mjs` | 10 / 10 pass | ✅ |
| 3 | 阶梯演练（enforce，limit=3） | 详见下方四步输出 | base 2/3 → 耗尽 `HALTED`（`budget-exhausted:2+2>3`）→ `topUp +5`（limit=8）→ `RUNNING` → 再扣 5 → 7/8 `RUNNING` | ✅ |
| 4 | 终封探针 | `scripts/r5_seal_probe.mjs`（既有件） | 本阶未跑（终封在 M5 切流阶统一落档，避免与 prod 只读窗口交叉） | ⏸ 交 M5 |

阶梯演练原始输出（实测）：

```text
base         {"ok":true,"over":false,"spent":2,"limit":3,"remaining":1,"state":"RUNNING"}
base-exhaust {"ok":false,"over":true,"spent":2,"limit":3,"remaining":1,"state":"HALTED","reason":"budget-exhausted:2+2>3"}
topup        {"ok":true,"runId":"r5-drill","limit":8,"spent":2,"state":"RUNNING","reason":null,"by":"ops#drill"}
after-topup  {"ok":true,"over":false,"spent":7,"limit":8,"remaining":1,"state":"RUNNING"}
final        {"runId":"r5-drill","limit":8,"spent":7,"state":"RUNNING"}
```

## 4. 回滚（三条，M4 已实跑前两条）

| 场景 | 开关 | 实跑证据 |
|---|---|---|
| 派发回旧实现 | `ROUTER_SCHED=legacy` | `ROUTER_SCHED=legacy node --test core/test.mjs` → 11 例 / fail 0 |
| 治理摘除 | `ROUTER_GOVERNANCE=off` | `ROUTER_GOVERNANCE=off node --test core/test.mjs` → 11 例 / fail 0 |
| 治理只记不拦 | `ROUTER_GOVERNANCE_MODE=monitor` | 默认档位即 monitor（`core/test-governance-p34.mjs` 两档对照用例） |
| 解线本身要撤 | `git revert <S1-S3 commit>` | 见 `docs/m4-retirement.md` §5 |
| **exe 回切（新→旧）** | `New-RouterProdSymlink.ps1 -Target router-l20.exe`（再退一档 `-Target router.exe`） | **S7b 已演练**：沙箱 dry-run 建链→重定向通过、旧件 sha 完整（`router-prod`=`router-l20`=`b193c5796ca22eec`、`router.exe`=`64676a990c8eb8a3`）；证据 `work/m4-s7b-rollback-drill.json` |
| 治理三档 | `ROUTER_GOVERNANCE=off` / `_MODE=monitor` / `_MODE=enforce` | **S7b 已演练**：off→不挂载 · monitor→只记不拦（spent 5 RUNNING） · enforce→`interrupted` + `HALTED` |

## 5. M5 切流口径（S7a 口径发现的落实项）

`ROUTER_EXE_HEAD` 是**运行时**读取（`bin/router-exe.mjs#resolveBuildHead`：env > `VERSION` 文件 > unknown），
不烧进二进制 —— 同一个 blob 复打出来的 exe 字节完全相同（S7a 实测 sha256 一致）。因此切流必须**成组**做：

| 步 | 动作 | 判据 |
|---|---|---|
| 1 | `powershell -NoProfile -File scripts/New-RouterProdSymlink.ps1 -Target router-m4.exe`（stable 链指向新 exe） | `router-prod.exe` sha16 == `router-m4.exe` sha16 |
| 2 | 停旧实例 → 起新实例，**启动口径注入** `ROUTER_EXE_HEAD=<切流时 git short HEAD>`（watchdog/计划任务 env），或在该窗口按流程写 `VERSION` | `GET /health` → `head == git HEAD`（G2 转绿） |
| 3 | 冒烟：`curl 127.0.0.1:3931/health` + 面板四页 + `node scripts/sea_build.mjs --verify-only dist/router-m4.exe` | 200 / `pg_target` 与线上一致 / 自检 PASS |
| 4 | 回滚点：`-Target router-l20.exe`（回到当前 prod exe）、`ROUTER_SCHED=legacy`、`ROUTER_GOVERNANCE=off` | 三条均已演练（§4） |

> 未做第 2 步而只换 exe 文件 = `head` 回落到 `VERSION`（13d8bce），G2 仍红。这是 M4 阶段刻意不动 `VERSION` 的直接后果，已登记。
