# 状态存储抽象 + 影子双写骨架（M1 ②）

> 实现：`core/state-store.mjs`。测试：`core/test-state-store.mjs`。接线：`router.mjs`（默认关闭）。
> 一句话：**旧 Board 仍是唯一真源；影子只写不读；开关关闭 = 零残留。**

## 1. 为什么要有这一层

M2 要把状态面迁到 Alma 原生存储（plan-weave 文件任务图 + `alma tasks`）。在那之前需要两样东西：

1. 一个**接缝**（`StateStore` 形状），让 M2 换实现时读路径只改一处；
2. 一条**旁证通道**（影子 JSONL），让 M2 能用「新旧对拍」证明迁移没丢状态。

M1 只立这两样东西，**不换真源**。

## 2. 契约（写死的边界）

| 项 | M1 规定 |
|---|---|
| 真源 | 旧 `core/board.mjs`（内存态 + board.json 快照） |
| 影子 | 追加写 JSONL（每行 `{schema, seq, type, at, payload}`），`schema = alma-state-shadow/v1` |
| 影子是否被读 | **否**。只有对拍/探针函数 `readShadowRecords()` 读，且不在生产读路径上 |
| 影子失败 | fail-open：异常计入 `stats.failures`，绝不影响 Board 与派发 |
| 开关 | `ROUTER_STATE_SHADOW=1`（也接受 `on`/`true`）；缺省关闭 |
| 目录 | `ROUTER_STATE_SHADOW_DIR`，缺省 `<runDir>/data/shadow`（runDir 已是 gitignore 的 `data/`） |
| 关闭态残留 | 零：不建目录、不写文件、不挂监听 |

## 3. 记录类型

| type | 何时 | payload |
|---|---|---|
| `attach` | 影子挂上时（含 nonce） | `{at, nonce}` |
| `task` | `task:created` / `task:updated` | `{task}`（整条任务快照） |
| `message` | `message` | `{message}` |
| `finished` | `finished` | `{finished}` |
| `reset` | Board 重载（`reset` 事件，若存在） | `{reason}` |

`seq` 单调递增（从 1 起），同日文件按日期切分：`shadow-YYYY-MM-DD.jsonl`。

## 4. 探针（M1 验收口径）

```bash
node -e "import('./core/state-store.mjs').then(m => console.log(m.shadowProbe({ dir: './data/shadow-probe' })))"
```

判据（`core/test-state-store.mjs` 覆盖）：
- 四类记录齐（attach/task/message/finished），seq 连续；
- 写→读回一致（任务状态变更能原样读回）；
- detach 之后不再追加，Board 事件仍自主流转（证明影子不是真源）；
- 目录不可写时 fail-open（不抛、计 failures）。

## 5. 回滚

| 场景 | 动作 | RTO |
|---|---|---|
| 影子写了脏数据 | 删 `data/shadow/**`（非真源，零影响） | 秒级 |
| 影子影响性能 | 不设 `ROUTER_STATE_SHADOW` 即关闭（下次启动生效） | 秒级 |
| 整层回退 | `git revert` 本提交（router.mjs 一行接线 + 一个模块 + 测试） | 分钟级 |

## 6. M2 接缝（下一阶只允许这样做）

1. 新增实现（如 `AlmaStore`）实现 `task()/tasks()/messages()/finished()` 四个读方法；
2. 读路径用开关 `ROUTER_STATE=legacy|alma` 二选一，**legacy 必须仍可用**（回滚总表登记）；
3. 影子升级为「双写 + 对拍」：同一事件同时写旧 Board 与新存储，读路径仍只读旧 Board，直到 diff=0（或白名单签字）；
4. 对拍脚本与白名单文件落 `work/`，结论进当阶 ledger。
