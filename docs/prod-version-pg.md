# Prod 版本单源与 PG 默认行为（Sprint 3）

## 1. 版本单源

真相源：**构建时 `git rev-parse --short HEAD` 写入的仓库根 `VERSION`
文件**（一行短 hash；`gitignored` 的构建产物，不入库——入库即与自身
commit 哈希互为因果、永远差一拍，只能是"构建时真相源"）。
唯一的覆盖手段是环境变量 `ROUTER_EXE_HEAD`（SEA 打包注入用）。
源码检出后 `VERSION` 不存在属正常：跑一次构建（或
`node scripts/sync-version.mjs`）即生成。

优先级（三处完全一致）：

```
ROUTER_EXE_HEAD（env） > VERSION 文件 > 'unknown'
```

| 消费方 | 读取实现 | 输出 |
|---|---|---|
| `router.exe version` | `bin/router-exe.mjs`（CJS 内联读同一文件） | `fork HEAD: <head>` + `head source: <来源>` |
| `GET /health` | `web/router-status.mjs` → `lib/version.mjs`（exe 可显式传入） | `head` / `head_source` / `built_at` |
| watchdog 日志 | `scripts/router-prod-watchdog.ps1` `Get-VersionHead` | 每行 `CHECK … head=<head>`，`-ShowConfig` 另有 `VersionHead/VersionSource` |

对账（BUILD_HEAD 与 HEAD 对齐可查）：

```powershell
node scripts/sync-version.mjs --check   # 对齐 exit 0，漂移 exit 1
curl http://127.0.0.1:3931/health       # head 字段 == git rev-parse --short HEAD
.\scripts\router-prod-watchdog.ps1 -ShowConfig  # VersionHead 同上
```

构建流水线在 SEA 打包前跑一次 `node scripts/sync-version.mjs`
（或直接注入 `ROUTER_EXE_HEAD`，优先级更高）。注意顺序：
先提交代码、**最后**生成 `VERSION`（`--check` 以"文件内容 == 当前
HEAD"为准；凡提交代码后未重跑 sync 即判漂移）。

## 2. PG 默认行为（无 router.config.json / 无 DATABASE_URL 时）

结论先行：**没有任何静默错连**。默认不连任何端口，行为显式、可覆盖。

| 组件 | 无连接串时的默认行为 | 覆盖手段（优先级从高到低） |
|---|---|---|
| `router.exe serve` | 零值只读桩：`/` 与 `/health` 照常 200，计数为 0；`degraded_reason` 说明原因；`--strict-pg` 下直接 exit 1 | `ROUTER_PG_URL` / `DATABASE_URL`（env） > `router-config.json` 的 `pg_url` > 空（零桩） |
| `core/board-pg.mjs` `createPgClient()` | 直接抛错（无默认值，不连 5432/5434） | 传参 `connectionString` > `ROUTER_PG_URL` > `DATABASE_URL` > 显式注入 `client` |
| watchdog 启动门 | PG 不通则 `skip-start`（绝不拉起实例）；探测目标默认 `127.0.0.1:5434`（沿用线上现状），但 `ROUTER_PG_URL`/`DATABASE_URL` 已设且无显式覆盖时自动从连接串解析 host/port；每次日志写明 `pg=<host>:<port>:(up|down)(<来源>)`，来源为 `explicit` / `pg-url` / `default` | `-PgHost/-PgPort`（param） > `PGHOST/PGPORT…`（env） > `ROUTER_PG_URL`/`DATABASE_URL` 解析 > 默认 `127.0.0.1:5434` |

默认行为说明（一句话）：没配 PG = 只读零桩 + 健康接口如实降级，
想写库就配连接串，想硬失败就加 `--strict-pg`。

## 3. Sprint 8 PG 对齐（单源单词汇）

共享实现：`lib/pg-target.mjs`（`resolvePgTarget` / `parsePgUrl`），
`core/board-pg.mjs` re-export，`web/router-status.mjs` `/health` 与
`scripts/router-prod-watchdog.ps1` 同优先级同词汇：

- 优先级：`-PgHost/-PgPort`（param） > `PGHOST/PGPORT…`（env） >
  `ROUTER_PG_URL`/`DATABASE_URL` 解析 > 默认 `127.0.0.1:5434`
 （pg-url 缺端口时按 postgres 缺省取 5432）；
- `source` 三选一：`explicit` | `pg-url` | `default`；
- `/health` 新增 `pg_target: {host, port, source}`（请求时实时解析；
  exe 侧 cfg `pg_url` 经 `pgUrl` 注入，env 为空时作为 pg-url 层）；
- watchdog `-ShowConfig` 新增 `PgTarget=host:port(source)`（`PgHost/PgPort/PgSource` 保留）。

端口矩阵：

| 场景 | HTTP | PG |
|---|---|---|
| 本地默认 | `127.0.0.1:3931`（`ROUTER_PORT` 可改） | 未配 = 零桩，不建连 |
| 线上现状 | 同上 | `127.0.0.1:5434`（watchdog 门 + 实际 `pg_url` 保持一致才拉起） |
| 连接串自带非默认端口（如 `:5433`） | 同上 | exe 直连该端口；watchdog 自动跟随（`PgSource=pg-url`），无需再传 `-PgPort` |
