---
name: host-acceptance-gate
description: C3 宿主验收闸规则（M4 降级档）——子代理报告必须带「宿主可复跑的验证命令 + 上一轮交付哈希」，否则不算交付；以规则+手工验收执行，不新增执行器。完整实作留 M5+。
---

# C3 宿主验收闸（M4 降级档：skill 规则 + 手工验收）

> 口径：按 M4 计划 §2 降级——**不新增执行器**，`previous_delivery_hash` 槽沿用 C5 模板（`core/dispatch-contract.mjs`）。
> 上游语义（pin 已补，见 NOTICE）：CrewVela `51525c6`
> · `src-tauri/src/multi_agent/executor.rs:3246-3331`（`verify_task_acceptance`：宿主执行验收命令，**空命令=未验证**）
> · `:3324-3350`（零测试判失败的启发式）+ `:3104-3130`（`verification_process` 命令构造）+ `:3970-3990`（交付哈希）
> · `managed_delivery.rs:640-750`（计划一致性 / 回执一致 / 入口入库 / 宿主复跑）
>
> **降级差距（明写）**：宿主**自动**执行验收（跑命令、判零测试、算哈希）本阶**未实作**——由宿主（人）按 §1 规则手工执行。
> 关联已有件：`core/verified-loop.mjs`（R1 只看退出码，不看措辞）、`core/dispatch-contract.mjs`（C5 模板槽）。

## 1. 三条硬规则（派单即写进任务书）

1. **验证命令必须可复跑**：任务书里给出 `verification_command`（一条能 exit 0/非 0 的命令），
   报告必须回传**同一命令**的退出码与关键输出；只说「已验证」＝未验证。
2. **交付哈希**：报告带 `delivery_hash`（本轮改动的路径集 + 内容摘要）；派单模板的
   `previous_delivery_hash` 槽用于「同一任务续派时证明改动确实前进」，槽为空即视为首轮。
3. **失败不掩盖**：验证非 0 / 缺命令 / 缺哈希 → 一律 `unknown`，按 R1 口径**不回灌**（不当作通过）。

## 2. 验收判定（宿主侧，人读）

| 情形 | 判定 |
|---|---|
| 命令 exit 0 + 哈希存在且与续派前的值不同 | 通过 |
| 命令 exit 0 但哈希与上一轮相同 | `unknown`（可能没改东西） |
| 未给命令 / 未回传退出码 | `unknown`（缺证据） |
| 命令非 0 | 失败（`taint`，记账但不回灌） |

## 3. 手工验收单（每阶落一次）

1. 取本阶任一子代理报告，检查是否带 `verification_command` + 退出码 + `delivery_hash`。
2. 在宿主侧**亲自复跑**该命令一次，比对退出码（不一致即判 `unknown`）。
3. 记录三列到 `docs/deployment-checklist.md`：任务号 / 命令 / 复跑退出码。
4. 续派场景抽查：`previous_delivery_hash` 与新一轮 `delivery_hash` 必须不同。

## 4. 降级声明与回滚

- **降级内容**：闸门由宿主（人）按规则执行，不新增 tool/执行器，不改 `core/dispatch-contract.mjs` 的模板槽。
- **登记位置**：`docs/deployment-checklist.md`「降级登记」栏 + `docs/15-points-status.md` C3 行。
- **回滚**：删本 skill 目录即可（零代码依赖）。
- **M5+ 补全**：补 `51525c6` verification_command 源 pin 行段 → 实作执行器侧自动校验 + 单测。
