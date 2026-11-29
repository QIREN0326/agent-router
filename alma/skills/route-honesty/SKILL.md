---
name: route-honesty
description: 路由诚实层（R3）——没匹配就说没匹配：matched:false + reason + note 三原因枚举，note 不许空；中文靠自建分词表获得可匹配性。判定用 core/route-honesty.mjs。
---

# 路由诚实层（R3 / 来源 Ruflo，中文分词表自建）

> 出处：ruflo@2d4180f `v3/@claude-flow/cli/src/mcp-tools/hooks-tools.ts:915-960`（matched / reason / note 语义）
> 与 `plugins/ruflo-mods/hooks/route/route-task.ts`（`matched:false` + `no-match-default`）（MIT，重写）。
> **中文分词表是自建的**（`core/route-honesty.mjs` 的 `ZH_TOKEN_TABLE`），不抄上游实现。
> 权威实现：`core/route-honesty.mjs`（`routeHonest` / `assertHonest`）。

## 输出契约（三元组 + 置信度）

- `matched:true` → `reason:'keyword-match'`，`tokens` 给出命中的词，`note` 说明「命中了什么 → 派给谁」。
- `matched:false` → `reason` 必取三原因之一，`note` **非空**，`confidence` 必须严格低于真命中（0.3 vs 0.6）。
- 调用方**必须**能只凭 `matched` 分支：默认建议不是决策。

## 三原因枚举（matched:false）

| reason | 何时 |
|---|---|
| `no-routable-text` | 整段没有可匹配的字词（纯符号/空白） |
| `non-latin-unmatched` | 含非拉丁文字（中文/西里尔等），自建分词表也没命中 |
| `no-match-default` | 有可匹配文本，关键词表未命中 → 落默认席位 |

## 中文可匹配性（Alma 增强）

- 上游的英文正则对中文天然匹配不上；本层用**自建中文分词表**（code / page / review / quick / plan 五组，含两字组合）做子串命中。
- 命中即 `matched:true`；仍然 miss 就诚实报 `non-latin-unmatched`，不要为了「有结果」把 miss 洗成 match。
- 扩表只改 `ZH_TOKEN_TABLE` 一处；新增组必须同时进 `routeHonest` 的 fallback 校验（席位名来自配置）。

## 接入点（§2.1#11）

- `core/magpie-route.mjs` 的路由组表：本层只**说清为什么**，排顺序仍归 magpie-route。
- 派单任务书里回填 `route_note` 槽（C5 模板保留位）：把 `note` 原样写进去，执行体知道「为什么是我」。

## 反面清单

- 不要把 `matched:false` 渲染成「已路由」（那是撒谎，比不路由更贵）。
- 不要在 note 里写空话（「未匹配」四个字不算 note，要写清哪一类 miss）。
- 不要硬编码席位名以外的 pane 标识（pane 只能运行时解析）。
