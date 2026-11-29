# 验收账本 · 新链压测改动独立复验（Evaluator）

- 复验时间（本地）: 2026-11-29（Evaluator 独立复跑，非采信 Developer 自报）
- 执行者: Evaluator（Alma 托管专员）· 模式: **只读复验**（唯一写入 = 本账本；不碰 prod/不碰 secrets）
- 对象: `D:\HermesData\agent-router-fork` @ `feat/alma-native`，未提交改动
  - 修改: `core/readiness.mjs`（judgeTask 索引外提 O(n²)→O(n)）、`core/sched-native.mjs`（kick 索引整轮建一次）
  - 新增: `scripts/stress-newchain.mjs` / `scripts/bench-readiness.mjs` / `scripts/bench-judge-paired.mjs` / `scripts/readiness-diff.mjs`
- **结论: PASS（4/4 项通过）→ 授权 commit + push qr/feat（由执行人执行），附带 2 项处置条件（见 §5）**

## 1. ① 等价性（O(n²) 修复）— PASS

| 证据 | 命令/方法 | 实测 |
|---|---|---|
| 基准忠实性 | `readiness-diff.mjs` 的 judgeTaskOld 等 4 个旧实现 vs `git show HEAD:core/readiness.mjs` 逐条比对 | 逐字复刻（判定顺序/理由串/返回形一致），基准可信 |
| **448,809 差分复跑** | `node scripts/readiness-diff.mjs --cases 20000`（Evaluator 独立重跑） | `{"ok":true,"cases":20000,"compared":448809,"diffs":0}` —— 与自报数字**逐位吻合**（LCG 固定种子 20261129，完全可复现） |
| 差分覆盖面 | 生成器含边界 | 缺件依赖/失败依赖/续派 followup/不在花名册/并发打满/已活跃/自指与前向依赖，全命中 |
| G8 决策对拍 | `node scripts/sched-compare.mjs`（旧 Scheduler kick() vs 新 simulateKick） | `problems=[] · whitelist=0 · exit 0` |
| G8 十五件专项 | `node --test`（G8 15 文件，逐字照抄 gates.mjs G8 命令） | **79/79 pass**（含 test-readiness 6/6、test-sched-native 7/7） |
| G7 契约快照 | `node scripts/schema-snapshot.mjs --check` | PASS（tools=10，快照无漂移） |
| **配对 A/B 无回归** | `node scripts/bench-judge-paired.mjs --repeats 7 --n 1920`（每实现独立子进程） | old=221.9ms → new=182.5ms，**Δ=−17.8%（更快）**，无回归，改善方向显著 |

语义审读（静态）：byId 为 id→对象引用 Map，kick() 过程中原地状态变更经索引仍可见；增删任务由 `length !== byId.size` 守卫触发重建。**残留理论边角**（记录不阻断）：kick 期间同长度的任务「原对象换新对象」且无增删时索引条目暂旧（旧实现逐调重建无此窗口）——需同步监听器在 start() 中拼接板任务才可触发，测试/压测均未触及；重复 id 板会令守卫每轮重建（安全方向，仅损性能）。建议后续把守卫改为 `this.board.tasks.length !== tasks.length` 一并消掉（非本阶必办）。

## 2. ② 隔离红线（4 个新脚本）— PASS

| 脚本 | 静态审读（grep prod/PG/secret/网络/落盘/子进程） | 结论 |
|---|---|---|
| `stress-newchain.mjs` | 常量硬编码黑名单 prod 3931 + PG 5432-5439（**不可 CLI 覆盖**）；删净 ROUTER_PG_URL/DATABASE_URL/PG* 环境变量；强制 ROUTER_BACKEND=memory、shadow=0；HOME/TMP 重定向至 runDir；net/http/fetch 猴补守卫（越界即抛+记违规）；只绑随机端口并断言≠黑名单；守卫自检仅用本地金丝雀、**零流量探测 prod/PG**；git sha 读 `.git/HEAD` 不 spawn | 红线有效 |
| `bench-readiness.mjs` | 仅 `execFileSync(node, -e <静态内联>)` + import core/readiness.mjs；零落盘/零网络/零 db | 红线有效 |
| `bench-judge-paired.mjs` | 同上模式 | 红线有效 |
| `readiness-diff.mjs` | 纯内存 import + stdout JSON | 红线有效 |

- 落盘containment：全部写入仅 `work/stress-newchain/<stamp>/`（evidence.json / report.md / run/**）。
- 运行证据（`2026-11-29T10-47-47-674Z/evidence.json`）：`verdict=PASS · failCount=0 · guardViolations=[] · zeroGuardViolations=true · guardSelfTestsIntercepted=6 · pgUrlSet=false · backendMode=memory`。
- 备注（非违规）：`--out` 参数可重定向 OUT_DIR 至任意外部目录——只写证据类文件、不触 prod/PG，但属红线软点，建议后续将 `--out` 白名单化或删去。

## 3. ③ work/stress-newchain/ gitignore 处置意见 — 建议「忽略全目录 + 账本留痕」

- 事实：根 `.gitignore` **不含** `work/stress-newchain/`（grep 0 命中；`git add -n work/stress-newchain` = **134 个文件会被暂存**；status 显示 `??`）。
- 陷阱：`git check-ignore -v work/stress-newchain/`（带尾斜杠）会误报命中 `.gitignore:33`——该行是**空行**，属 check-ignore 尾斜杠怪癖，**不可作为已忽略的依据**；去掉尾斜杠/查具体文件均返回未忽略。执行人**切勿**裸 `git add -A`。
- 内容：7 个时间戳运行目录 ×（evidence.json + report.md + run/** board/state/events/shadow），共 135 个未跟踪文件，均为可再生运行工件（`node scripts/stress-newchain.mjs` 可复产）。
- 仓规先例：`work/` 跟踪精炼小件（M3/M4/M6 账本、m4-s7a/s7b 证据 JSON），从不入库批量 run 目录。
- **处置意见（推荐）**：提交前在根 `.gitignore` 增一行 `work/stress-newchain/`；关键数字（verdict PASS、guardViolations=0、parity diffs=0、448,809/0）按先例摘入 sprint 账本留痕。备选（若要求全量证据入库）：只提交最新一跑的 `evidence.json`+`report.md` 2 件，忽略 `work/stress-newchain/**/run/`。两案均**不**把 134 件 run 工件入库。
- 附：`work/ledger-2026-11-29-operator-readonly-inspection.md`（Operator 巡检账本）按先例**应随本次提交入库**。

## 4. ④ G8 对拍面改动是否需双签 — 不触发双签，但须附本复验签字（Evaluator 为第二双眼睛）

- 事实：`core/readiness.mjs` 自述即「G8 决策对拍的新侧」，本次改动落在 G8 对拍面上。
- 门规文义（docs/ci-gates.md / docs/m6-retirement.md）：双签（Planner + Evaluator 两不同角色）挂在三处——(a) sched-compare **差异入白名单**（`docs/whitelists/sched-compare.json`）；(b) G4 冻结基线**重冻**；(c) 运行路径模块**物理删除**。另回滚总表封版门（18 行 ⇄ 代码）随 G8 走 `rollback-matrix.mjs --check`。
- 逐条对表：(a) 差分=0、`whitelist=0` → 无白名单条目 ✖ 不触发；(b) 79/79 全绿、零用例删改 ✖ 不触发；(c) 零删除 ✖ 不触发；回滚总表门绿（改动不触任何开关，`rollback-matrix.mjs --check` 18 行一致）→ 封版未破。
- **结论：按门规文义无需双签。** 但因改动直接落在 G8 对拍新侧，从严要求：**本 Evaluator 复验账本必须随提交留痕**（Developer 不得自证；本报告即对拍面变更的第二签名）。若后续 sched-compare 出现任何差异，白名单条目 + Planner/Evaluator 双签为强制前置——本次不适用。
- 可选闭环（便宜）：请 Planner 在账本加一行会签，把「对拍面变更」的会签链补满；不阻断本次提交。

## 5. 授权与处置条件

**PASS → 授权执行人 commit + push `qr/feat`**，条件：

1. **提交内容白名单**：`core/readiness.mjs`、`core/sched-native.mjs`、`scripts/{stress-newchain,bench-readiness,bench-judge-paired,readiness-diff}.mjs`、`work/ledger-2026-11-29-operator-readonly-inspection.md`、`work/ledger-2026-11-29-evaluator-acceptance.md`、`.gitignore`（新增 `work/stress-newchain/` 一行）。**禁止裸 `git add -A`**（会吞 134 件运行工件）。
2. 提交信息建议：`M6+/perf(readiness): judgeTask 索引外提 O(n²)→O(n)，等价性差分 448,809/0 + A/B −17.8% + G8 79/79；新增 stress/bench×2/diff 四脚本（prod/PG 零接触）+ 双账本`。

**若执行人判 FAIL 的回滚指令（备用，本次不适用）**：
```
git checkout -- core/readiness.mjs core/sched-native.mjs
git clean -f scripts/stress-newchain.mjs scripts/bench-readiness.mjs scripts/bench-judge-paired.mjs scripts/readiness-diff.mjs
git clean -fd work/stress-newchain/
```
（prod 侧零影响：本次改动未触 prod/PG/secrets，prod exe head=40e9f9e 不受工作区影响。）

---
**签字**: Evaluator（Alma 托管专员）· 4/4 PASS · 复验命令全部独立重跑，证据如上表
**复验红线遵守**: 未启动/未连接 prod 3931、未触 PG 5432-5439、未读 secrets；唯一写入 = 本账本
