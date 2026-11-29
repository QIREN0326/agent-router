---
name: dispatch-contract
description: 派单 prompt 契约模板（C5）——派给执行体的任务书是结构化契约：8 个必填槽 + 2 个预留槽（C3 交付哈希 / R3 路由说明），渲染与静态检查用 core/dispatch-contract.mjs。
---

# 派单 prompt 契约模板（C5 / 来源 CrewVela）

> 出处：crewvela@51525c6 派单任务书结构（MIT，重写）。
> 权威实现：`core/dispatch-contract.mjs`（`renderDispatchPrompt` / `checkDispatchPrompt`）。
> 模板镜像：`alma/skills/dispatch-contract/templates/dispatch-prompt.md`（槽位与实现同源，测试抓漂移）。

## 必填 8 槽（缺一律不发单）

| 槽 | 写什么 |
|---|---|
| `task_id` | 板上任务号（回执与账本按它对齐） |
| `goal` | 一句话目标 |
| `context` | 背景与相关文件路径（接手者没有你的上下文） |
| `constraints` | 约束与禁区（不能碰的目录/接口、权限边界） |
| `deliverable` | 交付物（文件/提交/报告） |
| `verification` | 验证方式：宿主跑这条命令，**按退出码判标签**（R1） |
| `report_format` | 首行必须是 `verdict: PASS|FAIL|BLOCKED` |
| `ownership` | 归属与提交：只提交自己改的文件，禁 `git add -A` |

## 预留 2 槽（可为空，槽位必须在）

- `previous_delivery_hash` —— C3 宿主验收闸回填：上一轮交付哈希进本轮任务书。
- `route_note` —— R3 诚实层回填：为什么派给这位执行体（没匹配也要说清）。

## 用法

1. 组装字段 → `renderDispatchPrompt(fields)`（缺必填槽直接抛错，不给半份契约）。
2. 发单前 `checkDispatchPrompt(text)`：`ok:false` 就不发，把 problems 带回上游。
3. 影子派单演练（M1 验收口径）：拿一份真实任务按模板渲染一次，文本进 ledger 存档。

## 反面清单

- 不要把「怎么验证」写成「请自行确认」——没有可执行命令就等于 `unknown` 标签（R1 直接拒回灌）。
- 不要省略 `ownership`：工作区是共享的，归属规则是唯一防止把别人改动卷进提交的闸。
- 不要让模板与实现漂移：改槽位必须同时改 `core/dispatch-contract.mjs`，`core/test-dispatch-contract.mjs` 会红。
