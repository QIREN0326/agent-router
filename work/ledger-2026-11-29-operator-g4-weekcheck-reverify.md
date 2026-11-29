# 巡检账本 · G4 四闸周检独立复验（Operator · 只验不改）

- 本地时间: 2026-11-29 20:03–20:15 (+0800) / UTC 12:03–12:15Z
- 执行者: Operator（Alma 托管专员，运维/验证 lane）
- 模式: **只读复验**（只调 wrapper 函数 + 只读进程/端口/文件/HTTP；不重启、不 kill、不改阈值、不改 cron、不碰 secrets、不动 prod）
- 结论: **C2/C4/C5/C6/C7 绿；C1 红（5 CRITICAL，全部为证据文件缺失）；C3 双源绿但 ragas 腿退化自比；汇总由 UNKNOWN 变为 FAIL**

## 0. ShowConfig 快照（复验时点的运行时真源）

| 项 | 值 |
|---|---|
| 复验用 wrapper（cron 实际解析件） | `D:/HermesData/scripts/g4_weekcheck_wrapper.py` · 19596 B · sha16 `266f572f675d7756` · mtime 2026-11-29 15:53 |
| 陈旧副本（未被 cron 使用） | `~/.hermes/scripts/g4_weekcheck_wrapper.py` · 14879 B · mtime 2026-10-21 12:12（C5 用 mtime、无 CHECK_SKIP、GATES_V3 指向已删 cache 树） |
| HOME / G4S | `D:/HermesData` / `D:/HermesData/cache/exec_g4_20261021`（**整棵树已不存在**） |
| GATES_V3（收口件） | `D:/HermesData/evidence/G4/G4_gates_v3.json` · 28260 B · sha16 `626f1e6ff2510035` · **generated_at=2026-10-21T10:43:03** · mtime 2026-11-29 18:53 |
| BASELINE | `D:/HermesData/evidence/G4/baseline.json` · 7724 B · sha16 `ef6720a528e2b9f4` · mtime 2026-11-29 18:53 · `sources.v3.sha16=10bbf0e503175f7a`（**≠ 现收据 626f1e6f…**） |
| SET_V1（canonical） | `cache/lv3_work/eval_set_v1.jsonl` · 17978 B · sha16 `644e75bf0193f860`（= `G4_dataset_fix_b.md` 记载值）· mtime 2026-11-29 19:54 |
| SET_FIX（C1 用集） | `cache/lv3_work/eval_set_v1_ev028fix.jsonl` · 17978 B · sha16 `9cb5125b48b13589` · mtime 2026-11-29 19:54 |
| 阈值（源码解析） | `eval_kappa_prime.py THRESHOLD=0.7` · `eval_pass5.py AGG_THRESHOLD=0.8` · `g4_gates_v2.py TH_*=缺件` |
| 阈值（baseline v2/v3） | kappa 0.7/0.7 · pass5 0.8/0.8 · RAGAS 0.8/0.8 |
| 阈值（收口件 g4_gates_v3） | kappa 0.7 · pass5 0.8 · RAGAS 0.8 |
| 判官 trio（全经 3425 代理，不直连） | `huanling-sonnet-opus/claude-sonnet-5-5` · `huanling-sonnet-opus/claude-opus-5-5` · `commandcode-plan/claude-sonnet-5-5`（url `127.0.0.1:3425/v1/*`，key 仅记 key_len） |
| 网关进程 | PID 86848 `python -m hermes_cli.main gateway run`，listen `127.0.0.1:8644`；profile: default + builder/coordinator/editor/researcher/writer（**5 会话**，共 1 pid） |
| magpie（3425） | PID 29724，`[::]:3425` LISTENING，gateway.json version 0.1.4572 / started 2026-11-23T10:27:41Z |
| cron 存储 | `D:/HermesData/cron/jobs.json` 94 jobs / **93 enabled**，last_run 2026-11-29T20:10:21；G4 周检 job `fc55d57cac72` next 2026-11-30T07:30，上次 11-23 07:31 status=error(exit 1) |
| 仓库 | `D:/HermesData/agent-router-fork` · feat/alma-native · HEAD `c1d2d99` · `qr/main...HEAD = 0 3` · `qr/feat/alma-native...HEAD = 0 0` · porcelain 空 |

## 1. 分闸验收表（PASS / FAIL / UNKNOWN）

| 闸 | 判定 | 实测值 | 判据 | 备注 |
|---|---|---|---|---|
| **C1 CiteGuard** | **FAIL** | `CRITICAL=5 (n=29, set=ev028fix)`；severity CRITICAL 5 / MINOR 1 / OK 23 | CRITICAL==0 | 5 条全为 `file_missing`（见 §2），非内容违规；与 19:55 产物同值（`run_at=2026-11-29T19:55:03`，sha16 `ae60411ce5224647`），可复现 |
| **C2 eval_set** | **PASS** | `cases=29 dup=False missing_fields=0 sha16=644e75bf0193f860` | 29 行/无重复/四字段齐 | canonical 读取正常（19:54 重建后 ACL 报错消失），sha16 与书面记载一致 |
| **C3 阈值真源** | **PASS（kappa/pass5）＋UNKNOWN（ragas src 腿）** | `kappa=0.7 pass5=0.8 ragas=0.8`，不一致项=无 | src==baseline==gates_v3 | `g4_gates_v2.py` 缺件后，ragas 的「src」腿已改成 `gv3.gates.RAGAS.threshold` 与自身比较（恒真）；RAGAS 源件本身另用 sha16 证真：`t44_ragas_result.json` `20c7794411e063f3` == 收据记载 |
| **C4 判官探针** | **PASS** | 三席 `http=200 ok=True`（14.3 s）+ 本地探活 `magpie3425/chat=OK, ollama/tags=OK` | 3 家 200 且可解析 | 探针用集=`eval_set_v1_ev028fix.jsonl`，与 LY4A 实测所用 `eval_set_v1_ev0601725fix.jsonl` 不同（观察项，不影响 200 判定） |
| **C5 新鲜度** | **PASS（防洗白生效）** | 锚点 `generated_at=2026-10-21T10:43:03` → **39.4 天** → `NEEDS_FULL_RERUN`；若按 mtime 只算 **0.05 天** | >28 天即需全量重跑 | 收据今日 18:53 被追加改写（mtime 刷新），generated_at 未被改 ⇒ 新口径正确拦住「改文件刷 mtime」的假绿；当前无 `STALE_NEEDS_RERUN` 闸 |
| **C6 RAG 检索** | **PASS（弱绿）** | `无在册周检产物` | 有产物则校验 | 11-23 那次仍有 `rag_eval_weekly_2026-11-22.json`，该件已于本次 cache 清理中消失；**缺产物返回 OK** 属静默变绿，建议改 UNKNOWN/待产 |
| **C7 指纹** | **PASS（有盲区）** | 4/4 无漂移：`eval_set_v1=644e75bf0193f860 · t44=20c7794411e063f3 · kappa_prime_v3=09ab51a08259de56 · pass5_v3=343c6fa9251315d4` | 与登记基线逐一相等 | 基线于 **19:55:03 首次登记**（紧随 19:54 重建）；4 键中 2 键指向**旧 goat 件**，LY4A 两件（`g4a2_kappa_prime_ly4a.json` / `g4_ly4a_pass5.json`）与收据、baseline.json 均未纳入指纹 → 关键产物变更不可见 |

**汇总口径**：无 CHECK_ERROR，存在 CHECK_FAIL → `WEEKCHECK_RESULT: FAIL`（rc=1）。基线里的 UNKNOWN 是「三闸读不到源件」造成的；源件 19:54 恢复后，红点收敛到 C1 一项。

## 2. C1 缺件清单（5 CRITICAL 的真实成因）

| 缺失路径（`cache/lv3_work` 下） | 命中 case | 存在 |
|---|---|---|
| `tooluse_p2l_20261018.txt` | EV-023, EV-024, EV-025 | ✘ |
| `tooluse_p2m_20261018.txt` | EV-026 | ✘ |
| `spec_gap1_20261020.md` | EV-029 | ✘ |

- `cache/lv3_work` 下已无任何 `tooluse*`；收据 v3 里 citeguard 是 `CRITICAL=0 / MINOR=1 / OK=28`（`evidence/G4/citeguard_v3.json` sha16 `430db6c1b442e785`，与收据记载一致），11-23 周检也是 `CRITICAL=0`。
- ⇒ C1 由绿转红是**被引用证据件被清理**所致（文件缺失 → 5 条 CRITICAL），不是判定规则或数据集内容漂移。
- 结论只记录不拦：C1 = FAIL，归因缺件；恢复 3 个源件（或改 C1 证据路径策略）后需重跑确认。**该动作属 developer 决策，本轮不做。**

## 3. 复算输出（自算，不取脚本结论）

### 3.1 κ′（Fleiss，28 例 × 3 席 = 84 评分）
- 逐例一致度 `P̄ = 0.904762`；边缘概率 `P_e = (78/84)² + (6/84)² = 0.867347`
- `κ′ = (P̄ − P_e)/(1 − P_e) = 0.037415 / 0.132653 = **0.2821**` ✔ 与留档 0.2821 一致
- 覆盖：`n_cases_used=28`（排除 EV-029：该 case 第 3 席一次调用失败，`total_calls=87 / failed_calls=1`）
- 席位过率：25/28 · 25/28 · 28/28（第 3 席全过 → 与另两席逐对 κ 均为 0，`pairwise_mean=0.2089` ✔）
- sha16 现算 `4006094eaa3640ae` == baseline `rerun_receipt.kappa_prime.sha16` ✔
- 判定：`0.2821 < 0.7` → **FAIL**（margin 目标 0.01，实测 −0.4179，`margin_ok=false`）

### 3.2 pass⁵（单判官 5 轮，29 例）
- A = 23/29 = **0.7931** ✔（留档 0.7931）；未达 4/5 的 6 例：EV-003/010/012/014/019/029 ✔
- B = 118/145 = **0.8138** ✔（留档 0.8138）；`failed_calls=0`
- sha16 现算 `ace35eb7608427f7` == baseline `rerun_receipt.pass5.sha16` ✔
- 判定：A `0.7931 < 0.8` → **FAIL**（B 单口径 0.8138 ≥ 0.8，闸按 A、B 双口径 → 仍未过）

### 3.3 收口口径一致性
- 收据 `all_pass=false`、baseline `all_pass_v3_ly4a=false`、`merged_verdict=FAIL（非 PASS）` 三处一致 ✔
- 但 baseline 内 `all_pass_v3=true`（10-21 goat 旧口径）**与 LY4A 现行结论反向**，未标 deprecated → 误读为绿的风险（记录，不改）

## 4. 基础设施 / 环境抽查

| 项 | 实测 | 判定 |
|---|---|---|
| 网关 PID 86848 | 存活，`gateway run`，listen `127.0.0.1:8644`；`hermes gateway list` 显示 default+builder/coordinator/editor/researcher/writer 共 5 会话全挂同一 PID | ✔ 与基线一致 |
| 3425（magpie，G4 判官出口） | PID 29724 LISTENING；C4 三席 3×200 全部经此端口；连接多为 ESTABLISHED | ✔ |
| PID 27124 | `tasklist` 无此 pid（日志仅存历史引用） | ✔ 与基线「27124 掉」一致，未尝试拉起 |
| prod 兜底 | 未触碰任何 prod 进程/watchdog；`action=none` 语义保持（未 kill、未 restart） | ✔ |
| 磁盘 | D: 954G 总 / 236G 用 / **719G 免**（25%）；C: 262G / 160G / **103G 免**（61%） | ✔ |
| bridge 增量 | `openhuman_bridge/tasks` **0 件**、`results` 11 件（最新 7-19），`logs/bridge_poller.log` 1,605,570 → **1,608,186 B / 44 s**（+2616 B）；增量内容 100% 为 `sse_error`：`localhost:7788` 拒连 `[WinError 10061]` | ✘ 空转（每 ~12 s 一条错误，无任务进出） |
| cron / 会话 | jobs 94/93 enabled，last_run 20:10:21（引擎在跑）；G4 周检 job 上次 exit 1、next 11-30 07:30 | ✔ |
| 仓库同步 | `qr/feat/alma-native...HEAD = 0 0`（已推）；`qr/main...HEAD = **0 3**`（main 未追平 3 个 feat 提交，含 20:10:35 他人提交 `c1d2d99`） | ⚠ 与基线「qr/main 0 0」不同，属 feat 前进导致 |

## 5. 遗留卡点（只登记，不拦、不改）

1. **C1 缺 3 个证据源件**（`tooluse_p2l_20261018.txt` / `tooluse_p2m_20261018.txt` / `spec_gap1_20261020.md`）→ 5 CRITICAL。归 developer 决定「恢复源件」还是「改证据路径策略」，恢复后必须重跑 C1 才能转绿。
2. **C3 ragas src 腿退化**：`cache/exec_g4_20261021/scripts/g4_gates_v2.py` 随整树缺失，ragas 现在自己和自己比（恒真）。建议把 `g4_gates_v2.py` 收入 `evidence/G4/` 或显式把该腿标 UNKNOWN（当前是「假绿」形态）。
3. **C7 指纹盲区**：未覆盖 LY4A 两件 + `G4_gates_v3.json` + `baseline.json`；且 `baseline.sources.v3.sha16=10bbf0e503175f7a` 与现收据 `626f1e6ff2510035` 不符（收据今日被追加改写）→ 漂移检测对「本轮最关键产物」失效。
4. **baseline.json 双口径并存**：`all_pass_v3=true`（goat 旧）与 `all_pass_v3_ly4a=false`（现行）同文件，缺 deprecated 标记 → 易被引用成假绿（PM/Developer 决策）。
5. **C6 静默变绿**：无 `rag_eval_weekly_*` 时返回 CHECK_OK；11-23 曾有产物，清理后消失 ⇒ 缺产物应至少 UNKNOWN/待产。
6. **bridge 空转**：:7788 OpenHuman RPC 不可达，`bridge_poller` 持续报 sse_error、日志稳定增长、tasks/results 零新增；pos 侧无真实任务流。
7. **wrapper 双副本漂移**：`~/.hermes/scripts/` 下仍是 10-21 旧版（mtime 锚点、无 SKIP、GATES_V3 指向已删树）。已证 cron 走的是 `D:/HermesData/scripts` 版（11-23 输出含 `CHECK_SKIP` 而旧副本无此关键字），但双份同名脚本仍是下次误接手的地雷。
8. **qr/main 落后 3 个提交**（feat 已推到 `qr/feat/alma-native`，main 未并）。

## 6. 红线遵守与披露

- 未重启/未 kill 任何进程（尤其未碰 prod watchdog 与
PID 86848/29724），未改 cron、未删库、未动网关配置。
- 未回显任何 secret：判官仅记录 model/url/key_len；日志里的 token 字段原样留在磁盘，未复制进账本。
- 未改任何阈值、判据、数据集、收据、baseline、manifest、指纹基线。
- **披露 1**：直调 `c1_citeguard()` 会写 `cache/lv3_work/g4_weekcheck/citeguard_2026-11-29.json`；运行前已备份、运行后**按字节还原**，还原后 sha16 `ae60411ce5224647` 与运行前一致。
- **披露 2**：C4 复测产生 3 次判官 HTTP 调用（经 3425）+ 2 次本地探活（零成本），未写入任何基线。
- **披露 3**：为查 bridge 增量做了两次采样，间隔 44 s；日志增长由 `bridge_poller` 自身错误循环产生，非本次操作写入。
- 未执行 `git fetch/pull/commit/push`；`git` 只用 `rev-parse/rev-list/status/for-each-ref/log`。
