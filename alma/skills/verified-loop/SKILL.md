---
name: verified-loop
description: verified 回路（R1）——标签只认验证命令的退出码：0=verified、非 0=taint、缺证据=unknown；taint/unknown 永不进训练或记忆。回灌前用 core/verified-loop.mjs 的 memoryWriteGate 判，默认 fail-closed。
---

# verified 回路（R1 / 来源 Ruflo）

> 出处：ruflo@2d4180f `plugins/ruflo-mods/hooks/loop/verifier.ts` + `loop/taint.ts`（MIT，重写）。
> 权威实现：`core/verified-loop.mjs`（`labelFromEvidence` / `labelFromExit` / `memoryWriteGate`）。

## 判定（确定性，不看措辞）

| 证据 | 标签 | 可回灌 |
|---|---|---|
| 有 verifier 命令 **且** 退出码 0 | `verified` | 是（且无 taint 信号） |
| 有 verifier 命令 **且** 退出码非 0 | `taint` | **否** |
| 没有 verifier 命令，或没有退出码 | `unknown` | **否** |
| 退出码 0 但本轮改测试 / 改验证器配置 / 收窄验证范围 | `verified` + taint | **否** |

- 子代理自述「全部通过」「测试绿了」**不是证据**：没有退出码就是 `unknown`。
- taint 信号三类固定枚举：`edited-tests` / `edited-verifier-config` / `narrowed-verifier`（写错的信号名不认）。
- taint 不改变结果词（退出码 0 仍是 verified），但**改变可回灌性**——这是本回路的全部意义。

## 门禁（fail-closed）

- `memoryWriteGate(record)`：只有 `trainable === true` 才 `ok:true`；`taint` / `unknown` / 带 taint 的 verified 一律拒写。
- 默认 `mode:'enforce'`；`warn` 只允许临时降级，且**必须落 ledger**。
- M1 只**立门**，不回灌：Alma 记忆写入点在 M3+ 接（先把门关住，再接管道）。

## 接入点

- 收割回调（宿主侧跑 `verification_command`，见 M4 的 C3）→ `labelFromExit(code)` → 账本。
- 记忆/训练写入点 → `memoryWriteGate(label)`；拒写要留一条可读原因，不要静默丢。

## 反面清单

- 不要因为「子代理说 PASS」就写 `verified`。
- 不要把 `npm test || true`、`npm test | tail` 这类退出码可能属于别人的命令当验证器（M4 的 C3 实作侧再收窄）。
- 不要在没有 taint 信号时虚构 taint（那会让账本失真）。
