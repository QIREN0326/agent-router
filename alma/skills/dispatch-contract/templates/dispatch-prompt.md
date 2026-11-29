# 派单任务书（契约模板 · C5）

> 用法：复制本模板填槽，或用 `core/dispatch-contract.mjs` 的 `renderDispatchPrompt(fields)` 生成。
> 槽位与实现同源：改槽位必须同步改 `core/dispatch-contract.mjs`（`core/test-dispatch-contract.mjs` 抓漂移）。
> 渲染后的文本直接作为子代理 prompt；首行 verdict 契约在 `## 回执格式` 槽里说清。

## 任务号

`task_id` —— 板上任务 ID（如 T7），回执与账本按它对齐。

## 目标

`goal` —— 一句话说清要达成什么；不写过程流水账。

## 背景与相关文件

`context` —— 接手者没有你的上下文：给路径、给现象、给已知结论。

## 约束与禁区

`constraints` —— 不能碰的文件/目录、不能改的接口、不可越过的权限边界。

## 交付物

`deliverable` —— 产出什么（文件/提交/报告），验收人怎么找得到。

## 验证方式

`verification` —— 可执行的验证命令；宿主按**退出码**判标签：0=verified，非 0=taint，缺证据=unknown。

## 回执格式

`report_format` —— 首行必须 `verdict: PASS|FAIL|BLOCKED`，正文附证据（命令 + 输出摘要 + 文件清单）。

## 归属与提交

`ownership` —— 只提交自己改的文件（禁 `git add -A`）；冲突先停手报告，不自行合并。

## 上一轮交付哈希

`previous_delivery_hash` —— 预留位（C3 宿主验收闸回填）；本轮无上一轮则留空。

## 路由说明

`route_note` —— 预留位（R3 诚实层回填）：为什么派给这位执行体；未命中也要写清是哪一类 miss。
