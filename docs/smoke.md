# 冒烟手册（Sprint 4 收敛版）

一页纸：watchdog 配置项、版本核对、端口/PG 矩阵、冒烟步骤、
`node --test` 全量运行法。所有命令均以仓库根
`D:\HermesData\agent-router-fork` 为当前目录；文档中的每个默认值、
环境变量名、命令都与脚本实现逐项对过（`scripts/router-prod-watchdog.ps1`、
`scripts/sync-version.mjs`、`lib/version.mjs`、`bin/router-exe.mjs`、
`web/router-status.mjs`）。

相关文档：`docs/prod-version-pg.md`（版本单源与 PG 默认行为的详细说明）。

## 1. watchdog 配置项表

脚本：`scripts/router-prod-watchdog.ps1`（单次探活：probe → maybe start → log → exit，
绝不拉起第二个实例）。分层：**环境变量 > 脚本参数 > 内置默认**；
内置默认值 = 线上现状（无覆盖时行为与旧硬编码脚本完全一致）。

| 参数名 | 环境变量（按优先级从左到右） | 内置默认 |
|---|---|---|
| `ExePath` | `ROUTER_EXE`、`ROUTER_EXE_PATH` | `D:\HermesData\agent-router-fork\dist\router-l17.exe` |
| `RouterHost` | `ROUTER_HOST`、`ROUTER_HEALTH_HOST` | `127.0.0.1` |
| `HealthPort` | `ROUTER_PORT`、`ROUTER_HEALTH_PORT`、`HEALTH_PORT` | `3931` |
| `HealthRoute` | `ROUTER_HEALTH_ROUTE`、`HEALTH_ROUTE` | `/health` |
| `FallbackRoute` | `ROUTER_HEALTHZ_ROUTE`、`ROUTER_FALLBACK_ROUTE`、`HEALTHZ_ROUTE` | `/healthz` |
| `PgHost` | `PGHOST`、`ROUTER_PG_HOST`、`PG_HOST` | `127.0.0.1`（见 PG 注） |
| `PgPort` | `PGPORT`、`ROUTER_PG_PORT`、`PG_PORT` | `5434`（见 PG 注） |
| `MissThreshold` | `ROUTER_MISS_THRESHOLD`、`MISS_THRESHOLD` | `2` |
| `CooldownMin` | `ROUTER_COOLDOWN_MIN`、`COOLDOWN_MIN` | `10`（分钟） |
| `LogDir` | `ROUTER_LOG_DIR`、`LOG_DIR` | `D:\HermesData\agent-router-fork\logs` |

版本覆盖（只读版本真相源，不参与探活）：

| 环境变量 | 作用 |
|---|---|
| `ROUTER_EXE_HEAD` | 版本真相源最高优先级（SEA 打包注入用），覆盖 `VERSION` 文件 |
| `ROUTER_VERSION_FILE` | 指定 `VERSION` 文件的替代路径（默认取脚本目录上一级的 `VERSION`） |

PG 注（Sprint 8 对齐，与 `lib/pg-target.mjs` 同优先级同词汇）：
`-PgHost/-PgPort`（param） > `PGHOST/PGPORT…`（env） >
从 `ROUTER_PG_URL` / `DATABASE_URL` 解析 host/port（缺端口取 5432） >
内置默认 `127.0.0.1:5434`（仅沿用线上现状）。每次日志写明
`pg=<host>:<port>:(up|down)(<来源>)`，来源为 `explicit` / `pg-url` / `default`；
`/health` 同步暴露 `pg_target{host,port,source}`（见 §4 ②′）；
无连接串时 router 本体起零值只读桩（不静默错连），见 `docs/prod-version-pg.md` §2。

探活语义（改动即回归）：先探 `HealthRoute`（`/health`），无任何 HTTP 响应才探
`FallbackRoute`（`/healthz`）；**任何 HTTP 状态码（含 404/500）都算存活**；
有同名进程存活时绝不拉起第二个实例（`action=none-proc-exists`）；
PG 不通时只记 `skip-start` 不拉实例；连续 `MissThreshold` 次无响应且过
`CooldownMin` 冷却才 `START`。

## 2. 版本核对步骤（BUILD_HEAD 与 HEAD 对齐）

真相源：构建时 `git rev-parse --short HEAD` 写入的仓库根 `VERSION`
（一行短 hash；gitignored 构建产物，不入库），唯一覆盖是 `ROUTER_EXE_HEAD`。
三处消费（`router.exe version` / `GET /health` / watchdog 日志）优先级完全一致：
`ROUTER_EXE_HEAD` > `VERSION` 文件 > `unknown`。

```powershell
# ① 对账：VERSION 文件 == 当前 git HEAD（对齐 exit 0，漂移 exit 1）
node scripts/sync-version.mjs --check
git rev-parse --short HEAD
cat VERSION

# ② router 健康接口的 head 字段应与上一致（需 router 运行中）
curl http://127.0.0.1:3931/health

# ③ watchdog 视角的版本应与上一致
.\scripts\router-prod-watchdog.ps1 -ShowConfig
# 期望含：VersionHead=<短 hash> / VersionSource=file:...VERSION
```

构建顺序：先提交代码、**最后**生成 `VERSION`
（`node scripts/sync-version.mjs`，或 SEA 打包前注入 `ROUTER_EXE_HEAD`）；
提交代码后未重跑 sync 即判漂移，属正常信号，重跑一次即可。

构建顺序（固定四步，Sprint 7 硬化为 CI 门，顺序即脚本）：

1. 先提交代码（`git status` 干净，`git commit` 落盘）；
2. 最后生成 `VERSION`：`node scripts/sync-version.mjs`（幂等，已对齐不写盘）；
3. SEA 打包：注入 `ROUTER_EXE_HEAD=$(git rev-parse --short HEAD)` 冻结版本
   （优先级高于 `VERSION` 文件；固定步骤全文见 `bin/sea-config.json` 的
   `_sea_build_gate` 键，或直接用第 2 步刚生成的 `VERSION` 文件打包）；
4. 验门：`node scripts/sync-version.mjs --check`（等价 `npm run version:check`），
   exit 0 才放行打包/发布。

CI 门（构建前置门，`--check` 只校验不写盘）：

- 口径单一：以"文件内容 == 当前 `git HEAD`"为准；缺文件/漂移一律 exit 1；
- 报错自带重建命令（`node scripts/sync-version.mjs`，复制即修复；
  重建命令尊重 `ROUTER_VERSION_FILE`，门与写同源）；
- 凡提交代码后未重跑 sync 即判漂移，属正常信号（`VERSION` 不入库就是为了
  不与自身 commit 哈希互为因果，见 `scripts/sync-version.mjs` 头注释）。

## 3. 端口 / PG 矩阵

| 场景 | HTTP | PG |
|---|---|---|
| 本地默认 | `127.0.0.1:3931`（`ROUTER_PORT` 可改） | 未配 = 零桩，不建连 |
| 线上现状 | 同上 | `127.0.0.1:5434`（watchdog 门 + 实际 `pg_url` 保持一致才拉起） |
| 连接串自带非默认端口（如 `:5433`） | 同上 | exe 直连该端口；watchdog 自动跟随（`PgSource=pg-url`），无需再传 `-PgPort` |

无 `router.config.json` / 无 `DATABASE_URL` 时：`router.exe serve`
以零值只读桩启动（`/` 与 `/health` 照常 200，计数为 0，
`degraded_reason` 说明原因）；`--strict-pg` 下直接 exit 1。
`core/board-pg.mjs` 无连接串直接抛错，不连 `5432`/`5434`。

## 4. 冒烟步骤（按序，5 分钟）

```powershell
# 0) 进仓库根
cd D:\HermesData\agent-router-fork

# 1) 脏区干净：应输出 nothing to commit, working tree clean
git status

# 2) 版本对齐：应输出 VERSION aligned 且与 git HEAD 同值
node scripts/sync-version.mjs --check

# 3) watchdog 默认配置快照：核对 Exe/HealthUrl/PgTarget(PgSource)/VersionHead
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/router-prod-watchdog.ps1 -ShowConfig
# 期望含：PgTarget=127.0.0.1:5434(default)（无覆盖时），PgSource=default

# 4) 健康接口（如 router 运行中）：head 应 == VERSION，pg_target.source 三选一
curl http://127.0.0.1:3931/health
# 期望含：head == VERSION，pg_target={host,port,source} 且 source ∈ explicit/pg-url/default

# 5) 全量测试：fail 必须为 0（见 §5）
node --test
```

任一步红灯即停：① 脏区 → 查 `.gitignore` / 入库记录；
② 版本漂移 → 先提交代码再重跑 `node scripts/sync-version.mjs`；
③ 配置快照不符 → 检查环境变量是否误覆盖（env 优先于参数）；
④ `head` 不一致 → 版本单源被旁路，查 `ROUTER_EXE_HEAD`；
⑤ 测试 fail → 先看 §5 偶发说明，排除后按回归处理。

## 5. `node --test` 全量运行法

```powershell
cd D:\HermesData\agent-router-fork
node --test
```

- 口径：仓库根默认发现（`core/test*.mjs`、`web/test*.mjs`、
  `chat-agent/test.mjs`、`lib/test-version-pg.mjs` 等全部计入），
  无需逐个文件枚举。
- 通过标准：**`fail 0`，`pass ≥ 209`（基线），`skipped 3` 为既有允许项**
  （Codex/ZCode 未安装等环境相关 skip）。
- 参考基线（Sprint 4 落笔时实测）：`tests 218 / pass 215 / fail 0 / skipped 3`，
  其中 218 = 212（Sprint 1 基线）+ 6（Sprint 3 新增 `lib/test-version-pg.mjs`）。
- 小范围冒烟（改动相关模块时先跑，fail 必须为 0）：

```powershell
node --test core/test-guard.mjs core/test-fake-agents.mjs core/test-fake-llm.mjs
node --test lib/test-version-pg.mjs
```

- 偶发说明：`web/test.mjs` 的 `cross-process task-board updates`
  为跨进程并发写文件测试，满载时有极低概率一次抖动
 （如 `119 !== 120`）；单跑 `node --test web/test.mjs` 重验，
  通过即非回归（已连续 3 次单跑全绿），勿动 `lib/store.mjs` 锁逻辑。

## 6. 计划任务闭环（Sprint 9：XML / 软链 / 日志轮转）

任务 `RouterProdWatchdog`（LogonTrigger + TimeTrigger，每 5 分钟探活
`http://127.0.0.1:3931/health`）。重建三命令（按序，任一机器 2 分钟闭环）：

```powershell
cd D:\HermesData\agent-router-fork
# ① 导出审计（只读，更新 XML 快照；脱敏占位符 __SCHED_USER_ID__ 保留）
powershell -NoProfile -ExecutionPolicy Bypass -Command "Export-ScheduledTask -TaskName RouterProdWatchdog"
# ② 稳定软链（默认硬链回退；升级 exe 后重跑一次即切换）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\New-RouterProdSymlink.ps1 -Target router-l17.exe
# ③ 重建任务（XML 导入，幂等；只改任务定义，不碰运行中 pid；先 DryRun 也行）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Register-RouterProdWatchdog.ps1 -WhatIfDryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Register-RouterProdWatchdog.ps1
```

- `scripts/router-prod-watchdog.xml`：脱敏快照（`__SCHED_USER_ID__` 占位），审计/重建源；
- `dist/router-prod.exe`：稳定路径（本机 gitignored；升级只改它指向的版本 exe）；
- 日志轮转：watchdog `.log` 5MB 转 `.log.1`（`ROUTER_WATCHDOG_LOG_MAX_BYTES` 可调），
  与 exe `router-<port>.log` 同口径；
- 红线：重建任务≠重启 prod；`START` 只在连续 Miss 且 PG 通且冷却过后才发生，
  绝不 `kill` 现有 pid（`action=none-proc-exists` 兜底）。
