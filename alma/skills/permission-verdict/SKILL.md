---
name: permission-verdict
description: 权限判决单调合并（R2）——只收紧、并列保留上游 ceiling、未知取最松、守卫位永不让。policy-gate / governance 前的前置判决用 core/verdict-merge.mjs，禁止任何路径让判决变松。
---

# 权限判决单调合并（R2 / 来源 Ruflo）

> 出处：ruflo@2d4180f `plugins/ruflo-mods/hooks/guard/verdict.ts:1-48`（MIT，重写）。
> 权威实现：`core/verdict-merge.mjs`（`stricter` / `mergeChain` / `isFinal` / `assertNoRelaxation`）。

## 四条语义

1. **只收紧**：`deny > ask > allow`。合并 = 取更严者；任何调用顺序、任何来源都不会让判决变松。
2. **并列保留上游 ceiling**：我方胜出时，上游的 `ceiling`（组织要求的那道审批）必须随行；上游已自带 ceiling 不改写。并列（同级）直接返回上游对象——它的 `rule` 就是「守卫位」读的那一条，不许重写或抹掉。
3. **未知最松**：上游判决形状不认识（不是 allow/ask/deny）按最松处理，我方意见照样生效；**不得**因为「不认识」把判决抬回宽松。
4. **守卫位永不让**：`decision === 'deny'` 即 `isFinal`；再合并也不会退让。

## 接入点（§2.1#12）

- `lib/policy-gate.mjs`（argv/工具级权限）与 `core/governance.mjs`（审批账本、熔断、白名单）：新判决必须**前置**到既有 gate，用 `stricter()` 合并，不允许替换/旁路既有 gate。
- 对拍（S2 尺）：`assertNoRelaxation(旧判决, 合并后判决)` 必须 `ok:true`；出现 `relaxed:true` = 门红 = 回滚该改动。
- 回滚：本件是独立模块，`git revert` 即回旧路径；旁路 = 不调用（fail-safe 仍是旧 gate）。

## 反面清单

- 不要把 `unknown` 当 `allow` 再「顺手放行」——未知按最松判、但仍受我方收紧约束；放行决定权永远在具体 gate。
- 不要在收紧时丢掉上游 ceiling（等于把审批要求悄悄降级）。
