# herdr 席位退役（用户铁律「零 Hermes」· M1 解线）

> 结论：**生产派发路径里不再有 herdr 席位**。任何会真起外部 `hermes/herdr` 进程的默认路径都被闸住。
> 适配器模块本身按 spec §2.2「先降级后退役」留到 M4 删除（原因见第 4 节），其单测仍绿。

## 1. 改了什么（解线清单）

| 位置 | 变更 | 结果 |
|---|---|---|
| `router.mjs` | 删除 `RUNNERS.herdr`、pane 准入块（`admitHerdrTask`）、结果文件收割分支、`herdr` 并发特例、`lib/herdr.mjs` 与 `core/pane-lease.mjs` 的 import | `--agents herdr` → `未知子代理: herdr（可选: ...）`，exit 2（明确拒绝，不静默降级） |
| `core/provider-registry-v2.mjs` | 5 席 `kind: herdr-pane → local-cli`；命令模板改本地 CLI；健康度只认**注入的可用性集合**；不再 import `lib/herdr.mjs` / 不再解析 `agent list` | 注册表不再有 pane 语义；`registrySnapshot().retired_kinds = ['herdr-pane']` |
| `core/magpie-route.mjs` | 默认 `exec`（= 会起外部进程）且未开 `ROUTER_HERDR_LEGACY=1` 时，`dispatchByRoute` 返回 `dispatched:false, reason:'herdr-retired'`；`listHerdrAgents()` 直接抛 `herdr-retired` | 旧 ops 页写端点不再回落外部席位；排序结果照常回包（排了但没派） |
| `core/l2-wireup.mjs` | 臂描述去 herdr 化；`armOfSeat` 去掉 `herdr → dispatch` 映射（codex=direct，其余=local） | 只改标注与映射，fail-open 行为不变 |
| `lib/config.mjs` | 删除 `DEFAULTS.herdr` 与 `HERDR_*` / `ROUTER_HERDR_*` 环境读取 | 配置面不再有 herdr 段 |
| `scripts/r2_drift_probe.mjs` | 删除（该探针的唯一语义是「pane 漂移重解析」，席位退役后无对象） | 探针不是测试，不涉及 G1/G4 基线 |

## 2. 保留但闸住的东西

- `lib/herdr.mjs` / `core/pane-lease.mjs`：**仍在仓内**，但没有任何生产 import（`core/test-herdr.mjs`、`core/test-pane-lease.mjs` 只测它们自己）。
- `ROUTER_HERDR_LEGACY=1`：一次性排障开关，只影响 magpie-route 的默认 exec 闸，不影响 router 派发（席位已无）。

## 3. 验收（`core/test-herdr-retirement.mjs`，5 例）

1. `router.mjs` 静态：无 herdr import / 无 `runHerdr|admitHerdrTask|releasePaneLease` / 无 `resultFile` / 无 `CFG.herdr`。
2. 行为：`node router.mjs x --agents herdr` → exit 2 + `未知子代理: herdr`。
3. 配置：`loadConfig()` 无 `herdr` 键；`lib/config.mjs` 无 `HERDR` 字面量。
4. 行为：`dispatchByRoute` 默认 exec → `dispatched:false, reason:'herdr-retired'`、`prompt_sent:false`、note 非空；
   `listHerdrAgents()` → 抛 `herdr-retired`。
5. 反作弊：适配器与 pane 租约**仍在仓内**（不允许用「删文件」假装退役，也不允许删测试装绿）。

## 4. 为什么模块删除押到 M4（而不是 M1 一起删）

- G4（`scripts/acceptance-gate.mjs` + `scripts/acceptance-baseline.json`）把约 25 个 herdr/pane 相关用例列入冻结 p2p 集：
  删模块 → 删这些用例 → **必须重冻基线**，而基线变更按 spec §6.1 需要 Planner + Evaluator 双签。
- M1 我（Developer）拿不到双签，所以选择「解线 + 保留模块 + 不动基线」：**门全绿，零 Hermes 执行面**。
- M4 清理阶一次性做三件事：删 `lib/herdr.mjs` + `core/pane-lease.mjs` + 两个测试文件 → 重跑全量测试 →
  用新报告 `--freeze` 重写基线（签字入 ledger）→ M6 `grep` 死引用归零。

## 5. 回滚

| 场景 | 动作 | RTO |
|---|---|---|
| 需要临时恢复 herdr 派发（历史证据复跑） | `git revert` 本退役提交（router 一处 import + 一个 RUNNERS 条目） | 分钟级 |
| 需要 ops 页临时真派发 | `ROUTER_HERDR_LEGACY=1`（仅 magpie-route 默认 exec 闸） | 秒级 |
| 注册表回退 | `git revert` provider-registry-v2 提交（kind/命令模板/健康度三处） | 分钟级 |
