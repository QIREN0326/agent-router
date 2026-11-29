# 部署清单（M4 建 · M5 实测 · M6 封版回写）· 降级登记 · 手工验收记录

> 纪律：**降级必须写进本清单**（计划 §2 裁决）——凡「可裁点走 skill 规则 + 手工验收」的，逐条登记落点、验收方式、责任人、M5 交办。
> 红线：M5 前零触 prod（`dist/router.exe` 不覆盖、pid 93744 / PG / watchdog 只读）、不碰 secrets、`VERSION` 不动。
> **M6 回写说明**：§1 的「M4 状态」列保留为历史快照，**当前真值见 §1.1（M5 切流实测）**；启动面三清单见 §6（M5 §9.4 交办项，M6 落档）。

## 1. 部署面（M4 交付形态 · 历史快照）

| 项 | M4 状态 | 说明 |
|---|---|---|
| 派发面 | 原生默认（`ROUTER_SCHED=alma`） | 新增 `core/sched-native.mjs` + `core/dispatch.mjs`；旧 `core/scheduler.mjs` 留作 `legacy` 回退 |
| 崩溃重放 | 原生（`core/recover.mjs`） | 仅 `--resume` + `ROUTER_RECOVER=replay` 时启用 |
| P3 结算账本 | 已挂（monitor 默认） | `core/governance.mjs#Ledger` 就地复用；`ROUTER_GOVERNANCE=off` 可整体摘除 |
| P4 预算 hardstop | 已挂（monitor 默认） | `BudgetBook` + `reservation`；`ROUTER_GOVERNANCE_MODE=enforce` 才硬停 |
| prod exe | **新 exe 已就绪、未切流**（`dist/router.exe` 零改动） | S7a 已由 Operator 打包 `dist/router-m4.exe`（sha16 `64f233683a72b67e` · 94138368 B · `/health` 200 零桩自检过）；M5 窗口才切流，见 §5 |
| `VERSION` | **未改**（13d8bce） | G2 红 + 已登记，M5 切流窗口由 Operator 结 |

### 1.1 部署面（M5 切流实测 · 当前真值）

| 项 | 实测值（M5 收口） | 采集方式 |
|---|---|---|
| prod 运行件 | `dist\router-prod.exe`（稳定链 **HardLink → `router-m4.exe`**，同字节 sha16 `64f233683a72b67e`） | 进程 `Path` + `(Get-Item ...).Target` + `sha256sum` |
| prod 进程 | 唯一 `router-prod`，pid **96900** | `/health.pid` + `Get-Process` |
| `/health` | `ok:true` · `backend=pg` · `pg_target 127.0.0.1:5434` · `strict_pg=false` · `head=35581e8` · `head_source=env:ROUTER_EXE_HEAD` · `pages=true` · `degraded_reason=null` | `GET 127.0.0.1:3931/health` |
| `VERSION` | `35581e8`（= 切流时 git HEAD） | `cat VERSION` |
| 构建物 | `dist/router-m4.exe` sha16 `64f233683a72b67e` · 94138368 B | `sha256sum` / `ls -l` |
| 回滚件 | `router-l20.exe` sha16 `b193c5796ca22eec`（在位未删）；更退一档 `router.exe` `64676a990c8eb8a3` | `sha256sum` |
| watchdog | 三个连续自然 5 分钟周期 `misses=0` / `lastStatus=up` / `procs=1` | `logs/router-prod-watchdog.state.json` |
| 八门 | **8/8 PASS · head=35581e8** | `node scripts/gates.mjs` |
| 回滚 RTO | 停 0.75s + 重指 443ms + 起/200 1.8s ≈ **3 秒**（≤5 分钟判据） | M5 账本 §7 |

> 切流后**残留口径**（M5 §9 登记，非阻断）：`built_at=unknown`（`head` 正确）；`ROUTER_EXE_HEAD` 在进程启动时冻结 → 每次 `VERSION` 变更后需**重启**才反映到 `/health.head`。M6 只改文档/门禁脚本，未重启 prod、未改 `VERSION`，故 `/health.head` 仍为 `35581e8`（M5 封版 sha）。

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
| 2 | 停旧实例 → 起新实例，**启动口径注入** `ROUTER_EXE_HEAD=<切流时 git short HEAD>`（watchdog/计划任务 env），或在该窗口按流程写 `VERSION`；**拉起命令走 §6 纪律 2 的 `Start-Process` 口径** | `GET /health` → `head == git HEAD`（G2 转绿）——`head` 只认 `/health`，不看 watchdog 日志（§6 纪律 3） |
| 3 | 冒烟：`curl 127.0.0.1:3931/health` + 面板四页 + `node scripts/sea_build.mjs --verify-only dist/router-m4.exe` | 200 / `pg_target` 与线上一致 / 自检 PASS |
| 4 | 回滚点：`-Target router-l20.exe`（回到当前 prod exe）、`ROUTER_SCHED=legacy`、`ROUTER_GOVERNANCE=off` | 三条均已演练（§4） |

> 未做第 2 步而只换 exe 文件 = `head` 回落到 `VERSION`（13d8bce），G2 仍红。这是 M4 阶段刻意不动 `VERSION` 的直接后果，已登记。

> **第 2 步「起新实例」的两条口径（M6 切流实证 · M7 固化为注释/文档，零逻辑改动）**：
> - **拉起口径**：Git Bash(MSYS) 下**禁用** `cmd //c start "" wscript.exe <vbs>`——`start` 内置命令叠加 MSYS 参数改写 = **静默空转**：无报错、无新进程、watchdog 日志零新增，看着「跑了」其实没跑（实测 2026-11-29 12:25:13：exe 未启动、日志零新增，**非** TEMP 类故障）。统一用 `Start-Process`：`powershell -NoProfile -Command "Start-Process wscript.exe -ArgumentList '<vbs>' -WindowStyle Hidden"`（实测 2026-11-29 12:26:40 拉起成功，RTO **1150ms**）。
> - **验收口径**：判据里的 `head` 一律以 `GET /health` 的 `head` 为准，**不看** watchdog 日志的 `head=` 列（watchdog 自解析 ≠ 运行进程 head，详见 §6 纪律 3）。
>
> 两条口径已同文固化在 VBS 头注释（`D:\HermesData\router-prod\routerprod_launch.vbs`）与 `scripts/router-prod-watchdog.ps1` 头注释——**只读注释，不改任何运行时分支**。

## 6. 启动面清单（M5 实测封版 · M6 回写，M5 §9.4 交办项）

prod 启动面共 **3 处**，缺任一 = 切流不生效或 `/health.head` 漂移。三处均为**机器状态**（非仓库代码），回退手段与实测值如下：

| # | 面 | M5 前 | 现役值（实测） | 回退 |
|---|---|---|---|---|
| 1 | 稳定链 `D:\HermesData\agent-router-fork\dist\router-prod.exe` | HardLink → `router-l20.exe` | **HardLink → `router-m4.exe`**（同字节 `64f233683a72b67e`；本机无 symlink 权限，走既有硬链回退） | `New-RouterProdSymlink.ps1 -Target router-l20.exe`（秒级） |
| 2 | VBS 启动器 `D:\HermesData\router-prod\routerprod_launch.vbs`（`RouterProd` / `RouterProdBoot` 两个登录任务都走它） | 硬编码 `router-l20.exe` | 走**稳定链** `router-prod.exe`；`ROUTER_EXE_HEAD` 由 `VERSION` **单源读取后注入**（不硬编码版本值）+ 注入 `ROUTER_VERSION_FILE`；原 TMP/TEMP 硬化保留；**M7 头注释已固化纪律 2 / 纪律 3（仅注释，零逻辑改动）** | 备份 `work/m5-2026-11-29/12-routerprod_launch.vbs.bak-pre-M5`；M7 注释改动前备份 `work/m7-2026-11-29/00-routerprod_launch.vbs.bak-pre-M7` |
| 3 | watchdog exe 口径（`router-prod-watchdog.ps1` 的 `$DefaultExe`） | 默认 `router-l20.exe` | **不改仓库代码**：HKCU `ROUTER_EXE=<...>\dist\router-prod.exe` + `ROUTER_VERSION_FILE=<...>\VERSION`（机制声明 env > param > default；task 上下文实测生效） | `setx ROUTER_EXE ""` / `setx ROUTER_VERSION_FILE ""` |

**纪律 1（M5 事故 1 的永久纠正）**：停 prod 一律 `cmd //c "taskkill /PID <pid>"`——Git Bash(MSYS) 会把 `/PID` 改写成路径，导致旧实例未停、双实例抢单端口。

**纪律 2（M6 切流实证 · 拉起口径 · M7 固化为注释）**：Git Bash(MSYS) 下**禁用** `cmd //c start "" wscript.exe <vbs>`——`start` 内置命令叠加 MSYS 参数改写 = **静默空转**：无报错、无新进程、watchdog 日志零新增，看着「跑了」其实没跑。实证（2026-11-29 12:25:13 首拉）：exe 未启动、日志零新增，**非** TEMP 类故障；二次拉起（12:26:40）改用 `Start-Process` 成功，RTO **1150ms**。统一口径：

```bash
# ✅ 唯一允许的 Git Bash 拉起命令
powershell -NoProfile -Command "Start-Process wscript.exe -ArgumentList 'D:\HermesData\router-prod\routerprod_launch.vbs' -WindowStyle Hidden"
```

> **判据：命令返回 0 ≠ 拉起成功。** 拉起成立必须同时见：① `GET /health` 200；② **pid 变化**（对比停前 pid）；③ watchdog 日志新增 `CHECK …` 行。三条缺任一 = 没起来（多半就是纪律 2 的空转）。
>
> 同文固化位置：VBS 头注释 + `scripts/router-prod-watchdog.ps1` 头注释（该脚本自身用 `Start-Process` 拉起，与本纪律同源）。

**纪律 3（M6 切流实证 · head 验收口径 · M7 固化为注释）**：watchdog 日志行尾的 `head=<value>` 是 **watchdog 自己**按 `env ROUTER_EXE_HEAD` > `ROUTER_VERSION_FILE`/`VERSION` 文件 > `git rev-parse` 解析出来的**当前构建头**，**不等于**被它探测的那个**运行进程的 head**——运行进程的 head 在**启动时冻结**（VBS 注入 `ROUTER_EXE_HEAD` 时定格），此后 `VERSION`/git HEAD 前进都不回灌该进程，两者必然漂移。实证：2026-11-29 12:22:51 watchdog 行 `head=40e9f9e`，而在跑的 pid 96900 的 `/health.head` 仍是 `35581e8`（该行自证漂移）。

> **验收只认 `GET /health` 的 `head` 字段**（运行进程自报）。watchdog 日志的 `head=` 列仅作「watchdog 自身解析口径」的诊断用，**不得**用作切流 / 发版 / 验收判据；同理，`/health` 也只认**在跑那一个实例**自报的 head。
>
> 同文固化位置：VBS 头注释 + `scripts/router-prod-watchdog.ps1` 头注释（该脚本头部原「CHECK 日志 head 与 /health 一致」的说法已就地更正为「watchdog 自解析 ≠ 运行进程 head」）。

**顺序不可换**：运行中的镜像被 Windows 锁住 → **先停进程，再重指链接，最后拉起**。

## 7. 回滚与封版索引

| 索引 | 文件 |
|---|---|
| 回滚总表（封版，开关 ⇄ 代码一致门） | `docs/rollback-matrix.md` + `docs/retirement/rollback-matrix.json`（`node scripts/rollback-matrix.mjs --check`） |
| 退役清单（8 目标 / 两档 wave / 延后登记） | `docs/retirement/m4-retirement.json`（`node scripts/retirement-scan.mjs --check`） |
| M5-deferred 续办评估 | `docs/m6-retirement.md` |
| M5 切流账本（时间线 / 事故 / RTO） | `work/ledger-2026-11-29-M5.md` + `work/m5-2026-11-29/**` |
| M6 封版账本 | `work/ledger-2026-11-29-M6.md` + `work/m6-2026-11-29/**` |
