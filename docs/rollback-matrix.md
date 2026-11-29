# 回滚总表（封版 · M6）

> 机读真相：`docs/retirement/rollback-matrix.json`（`node scripts/rollback-matrix.mjs --write` 生成）。
> 门禁：`node scripts/rollback-matrix.mjs --check`（尺 S8「回滚总表开关与代码一致」+ GX7「回滚可达」；并入 G8）。
> 纪律：本表**只写实测**——每一条「有开关」都必须在声明的代码文件里真的被读；每一条「无开关」都必须在代码里**零出现**。
> 红线：本表不含任何 secrets；不含 prod 写操作；回滚动作一律为「停/重指/拉起」或 `git revert`。

## 0. 封版口径（一句话）

**switches 11 条**（代码内实测可读，秒级回退）· **发布面 1 条**（prod 切流，≤5 分钟）· **无运行开关 5 条**（3 个降级 skill + 2 个库/子面）+ **分支级 revert 1 条** = 18 条，覆盖 15 机制点 + 分发链 + 退役件。

与 spec §8.2 的差异（**发现，非自裁**）：§8.2 列了 5 个本仓**从未实作**的开关名，本表按实测改为「无开关」并让门禁断言其零出现：

| spec §8.2 列的开关 | 本仓实测 | 处置 |
|---|---|---|
| `ROUTER_CLAIMS=legacy` | 代码零出现（`core/claims9.mjs` 是库，唯一消费者是单测） | 记「无开关」；将来接运行路径时必须同时补开关 + 回写本表 |
| `ROUTER_SETTLE=off` | 代码零出现（P3 摘除粒度由 `ROUTER_GOVERNANCE=off` 承担） | 合并进 `governance-off` 行 |
| `ROUTER_BUDGET=off` | 代码零出现（P4 走 `ROUTER_GOVERNANCE` + `_MODE`；R5 已降级 skill） | 拆成 `governance-off` / `governance-mode` / `budget-r5` 三行 |
| `ROUTER_LIVENESS=off` | 代码零出现（P5 已降级 skill，无运行件） | 记「无运行件」 |
| `ROUTER_VERIFY_GATE=off` | 代码零出现（C3 已降级 skill，无运行件） | 记「无运行件」 |

## 1. 运行态开关（11 · 代码内实测）

| row id | 组件 / 机制点 | 开关（env） | 取值 ↔ 默认 | 代码落点 | 回滚动作 | RTO |
|---|---|---|---|---|---|---|
| `state-read` | 状态源读（M2） | `ROUTER_STATE` | `legacy` \| `alma` ↔ **legacy** | `core/alma-store.mjs` | 切回旧 Board 读路径（默认档即回滚档） | 秒级 |
| `state-shadow` | 影子双写（M1） | `ROUTER_STATE_SHADOW` | `1`/`on`/`true` ↔ **未设** | `core/state-store.mjs` | 关闭即零残留（只写不读） | 秒级 |
| `admission` | 准入 P1 | `ROUTER_ADMISSION` | `table` \| `legacy` ↔ **table** | `core/admission.mjs` | `legacy` = 旁路放行（回旧准入） | 秒级 |
| `mcp-session` | 会话 MCP 三工具 C4 | `ROUTER_MCP_SESSION` | `1`/`on`/`true` ↔ **未设** | `core/session-tools.mjs` | 关闭 = 回旧工具面（RPC 旧路径仍在） | 秒级 |
| `mcp-direct` | board MCP 传输形态（C4/M2） | `ROUTER_MCP_DIRECT` | `1`/`on`/`true` ↔ **未设（=RPC）** | `lib/board-server.mjs` | 关 = 回 `core/rpc.mjs` 旧传输 | 秒级 |
| `sched` | 派发面 P2/C1 | `ROUTER_SCHED` | `alma` \| `legacy` ↔ **alma** | `core/dispatch.mjs` | `legacy` = 旧 `core/scheduler.mjs`（逐字未改） | 秒级 |
| `lease` | 租约回收 C1 | `ROUTER_LEASE` | `on` \| `off` ↔ **on** | `core/lease.mjs` | `off` = fail-safe（不回收只告警） | 秒级 |
| `recover` | 崩溃重放（M4） | `ROUTER_RECOVER` | `replay` ↔ **未设** | `router.mjs` | 去掉 `replay` = 回旧默认（中断即失败） | 秒级 |
| `governance-off` | P3 结算 + P4 预算 | `ROUTER_GOVERNANCE` | `off` ↔ **未设（=挂载）** | `router.mjs` | `off` = P3/P4 整体不挂 | 秒级 |
| `governance-mode` | P4 预算硬停档 | `ROUTER_GOVERNANCE_MODE` | `monitor` \| `enforce` ↔ **monitor** | `core/governance.mjs` | 回 `monitor`（只记不拦） | 秒级 |
| `herdr-legacy` | herdr 席位（M1 已退役） | `ROUTER_HERDR_LEGACY` | `1` ↔ **未设** | `core/magpie-route.mjs` | 仅一次性排障（不影响 router 派发） | 秒级 |

> 全部为 **env 档位**回退，无 schema 迁移、无数据回写；非法值一律 fail-safe（显式报错或回落默认档，逐条见各文件 `*Mode()` 实现）。

## 2. 发布面（1 · 分钟级）

| row id | 组件 | 开关形态 | 回滚动作 | RTO | 演练 |
|---|---|---|---|---|---|
| `prod-exe-link` | prod 切流（稳定链 → exe） | symlink/硬链 target（`router-prod.exe` → `router-m4.exe`） | ① `cmd //c "taskkill /PID <pid>"`（非强制，实测 0.75s）② `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/New-RouterProdSymlink.ps1 -Target router-l20.exe`（实测 443ms）③ `wscript.exe D:\HermesData\router-prod\routerprod_launch.vbs`（≈1.8s 到 `/health` 200） | **≤5 分钟（M5 实测 ≈3 秒）** | M4 S7b 演练（沙箱三路径 PASS，`prodTouched=false`）+ M5 §7 真链实测（461/443ms 重指） |

- `router-l20.exe`（sha16 `b193c5796ca22eec`）与 `router.exe`（`64676a990c8eb8a3`）**在位未删**；回滚判据：`/health` pid 变、`head` 仍 = HEAD、面板 200、PG 计数不变、watchdog 下一周期 `procs=1`。
- 顺序要紧：运行中的镜像被 Windows 锁住 → **必须先停再重指**（M5 事故 1 的根因，已写入 M5 账本 §7）。

## 3. 无运行开关（5 · 降级 / 库 / 子面）

| row id | 组件 / 机制点 | 本仓「不应存在」的开关名 | 为什么没有开关 | 回滚/降级手段 | 落地件 |
|---|---|---|---|---|---|
| `claims9` | Claims 9 态 R4 | `ROUTER_CLAIMS` | 库已落地但**未接运行路径**（消费者只有单测）→ 无运行态可切 | `git revert` 该件 | `core/claims9.mjs` |
| `settle-p3` | 结算账本 P3（单独摘除粒度） | `ROUTER_SETTLE` | P3/P4 同生同死，摘除由 `governance-off` 承担 | 经 `ROUTER_GOVERNANCE=off` | `core/governance-p34.mjs` |
| `budget-r5` | 预算阶梯 / 终封 R5 | `ROUTER_BUDGET` | M4 已**降级**为 skill 规则 + 手工验收，无运行件 | 不适用（无运行件）；P4 硬停面由 `governance-mode` 承担 | `alma/skills/budget-ladder/SKILL.md` |
| `liveness-p5` | 看门狗 / liveness P5 | `ROUTER_LIVENESS` | M4 已**降级**为 skill 规则 + 手工验收；既有 `router-prod-watchdog.ps1` 属运维面（M5 只读观测） | 不适用（无运行件） | `alma/skills/watchdog-liveness/SKILL.md` |
| `verify-gate-c3` | 宿主验收闸 C3 | `ROUTER_VERIFY_GATE` | M4 已**降级**为 skill 规则 + 手工验收；验收语义复用 `core/verified-loop.mjs` | 不适用（无运行件） | `alma/skills/host-acceptance-gate/SKILL.md` |

## 4. 分支级 revert（1）

| row id | 组件 | 回滚动作 | RTO | 状态 |
|---|---|---|---|---|
| `rpc-retirement` | 退役件（`core/rpc.mjs` / `lib/*-main.mjs` / `core/scheduler.mjs` 物理删除） | 分支级 `git revert` 退役提交序列 | 分钟级 | **本阶无对象**：M6 未删除任何文件（物理删除需基线重冻双签，未签 → 登记延后，见 `docs/m6-retirement.md`） |

## 5. 回滚演练点（spec §8.3 逐条对账）

| 演练点 | 要求 | 实测证据 |
|---|---|---|
| M4 末（F2 前） | 全部 feature flag 逐个抽测 + 退役件 revert 预演 | `work/ledger-2026-11-29-M4.md` §5/§7、`work/m4-s7b-rollback-drill.json`（`verdict=PASS prodTouched=false`） |
| M5 窗口前 | symlink 回切实测，RTO ≤5 分钟 | M5 账本 §7（停 0.75s + 重指 443ms + 起 1.8s ≈ **3 秒**）；`[07][08]` |
| M6 | GX7 复核：开关矩阵与代码一致（S8 尺） | **本表 + `scripts/rollback-matrix.mjs --check`**（并入 G8；`--check` 双向断言：不许虚构开关、不许把降级点说成有开关） |

## 6. 复跑（可复制）

```bash
node scripts/rollback-matrix.mjs --check          # 本表门（应 exit 0）
node scripts/rollback-matrix.mjs --check --json   # 机器可读（进 ledger）
node scripts/rollback-matrix.mjs --write          # 只改口径时才跑：重冻机读件并落账
node --test core/test-rollback-matrix.mjs         # 门自身的 6 例（含「能抓出虚构开关」反作弊）
```

## 7. 口径边界（不夸大）

- 本门证明的是「**总表与代码字面一致**」：开关名在声明的文件里被读、未实作的名字在运行路径代码里零出现、落地件真实存在。
- 它**不**证明各开关在 prod 现场切成后的业务效果——那由各点的单测/对拍（G1/G8）与 M5 观测窗（`recheck-m5.sh`）承担。
- 新增/删除任何开关时，同一次提交内必须：改 `scripts/rollback-matrix.mjs` → `--write` → 回写本表 → 跑 `--check`。
