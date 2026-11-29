# 文件头出处规范（轨 A · spec §7.2/§7.3）

本仓任何**源自**三家机制源（CrewVela / Paperclip / Ruflo）的代码或文档片段，文件头必须留出处；
即便是重写件也要留头（标明 rewritten，不冒充原创）。主账是仓根 `NOTICE.md`（勿双源）。

## 1. 头格式

```js
// <ID> · <一句话职责>（<里程碑/件级>）。
// Derived from <repo>@<commit> <path>:<lines> (<license>); rewritten for Alma.
//
// 机制：<上游到底做了什么，两三行>
// 与原实现的差异（有意）：<可枚举的偏差，没有就写「无」>
```

- `<repo>@<commit>`：`crewvela@51525c6` / `paperclip@629281b1` / `ruflo@2d4180f`（pin 见 `docs/version-ledger.md`）。
- `<path>:<lines>`：**必须有行段**。M4 之前未定稿的行段写 `(M<n> 实作时补行段)`，并在 NOTICE 里同口径标注。
- `<license>`：MIT（本项目当前无 Apache 来源）。
- 重写件写 `rewritten for Alma`；纯数据表/枚举逐字复制时才写 `copied verbatim`，并在 NOTICE 里注明 + 保留上游 copyright 副本。

## 2. 反向义务（重要）

`scripts/license-check.mjs` 做**双向对齐**：

1. NOTICE 里每条机制的「实际改动文件」列，其文件应带对应头（人查，抽查 3 个/阶）。
2. 仓内任何带 `Derived from` 头的文件，**必须**在 NOTICE 里出现（脚本强制，缺一条 G3 红）。

所以：新增派生文件 → 同一次提交里补 NOTICE 行；删派生文件 → 同一次提交里删 NOTICE 行（或标 retired）。

## 3. Alma 自有件

无上游派生的文件不写 `Derived from`，头里写 `Alma original` 或直接写职责说明。
**不要**给自有件加假出处（会让 NOTICE 反向检查失真）。

## 4. ruvocal 特别条款

`ruflo/src/ruvocal/**`（Apache-2.0）整目录不读不抄不依赖。允许出现该字面量的文件仅限「规则陈述文件」
（`NOTICE.md`、`scripts/license-check.mjs`、`core/test-license-check.mjs`、本文件）；
其他任何集成产物出现该名字 = G3 红（M6 用同口径 `grep` 终检）。

## 5. 检查命令

```bash
node scripts/license-check.mjs          # G3 门：NOTICE/文件头/ruvocal/三仓只读
node scripts/license-check.mjs --json   # 机器可读，进 ledger
```

## 6. M6 终检口径（已封版）

轨道 A 的终检就是**同一套脚本、同一条命令**，不另立口径（避免「终检标准与每阶标准不同」的双标）：

- `ruvocal` 终检 = `checkRuvocal()`，即「集成产物零引用 + 文档里只允许规则陈述句」；
- 派生件终检 = `checkHeaders()` 的反向对齐（带 `Derived from` 头者必须在 NOTICE 记账）；
- 三仓只读终检 = `checkUpstreams()`（`head==pin` 且 `git status --porcelain` 为空）。

终检实测结论落在 `NOTICE.md` 文末「M6 终检（封版实证）」表 + `work/ledger-2026-11-29-M6.md`。
