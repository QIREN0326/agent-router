# Developer 账本 · P2 文档小债（O1 门×阶矩阵补 M7 行 + O2 措辞修正）· 2026-11-29

- 执行者: Developer（Alma 托管专员）· 仅 docs-only，零逻辑改动
- 对象: `D:\HermesData\agent-router-fork` @ `feat/alma-native`（基线 HEAD=c1d2d99，基线 `VERSION`=40e9f9e）；本账本随本次提交入库
- 依据: Alma `work/dispatch-2026-11-29-postM7-cadence-upstream-docs.md` §4 工单 P2；O1/O2 观察出处 Alma `work/ledger-2026-11-29-M7-evaluator-reverify-r2.md` §7（Evaluator 签字 2026-11-29 20:25）
- 结论: **PASS**（门禁 7/8，唯一红 = G2 已登记冻结耦合，非新破口；fail=0；secrets 零命中）

## 1. 改动清单（diff --stat，基线 c1d2d99）

```
 docs/ci-gates.md                            | 18 ++++++++++++++++++
 work/ledger-2026-11-29-M7-stress-closure.md |  2 +-
 2 files changed, 19 insertions(+), 1 deletion(-)
```

- 改动面仅 `docs/` 与 `work/` 账本两处；`core/`、`scripts/`、`dist/`、`VERSION` 零改动。

## 2. O1 · `docs/ci-gates.md` 门×阶矩阵补 M7 行

- 新增「门 × 阶（M7 行 · 压测收口）」段：G1–G8 八门表 + 段后注记，登记 M7 门禁总态 **7/8 门绿**。
- G2 行登记 **冻结耦合**：`VERSION`=40e9f9e（prod `/health.head_source` 运行时真相源）!= HEAD=c1d2d99，属「时间戳式」红；M7 授权内「`VERSION` 不动 / 零触 prod」⇒ 不可在 M7 内消红；**消红路径沿 M6 行**（下一 prod 窗口由 Operator 重启，或 F3 签字合 main 后成组写 `VERSION`）。
- 数字全部取自实测与已签字账本，无新造数：
  - G1 365/361/0/4、G4 `verdict=PASS p2p=322 f2p=1`、G7 `tools=10 reserved=15+3+2+2`、G8 15 文件专项 + sched-compare 差异=0 + 退役清单门 + 回滚总表门 18 行一致；
  - G6 只读：`pid 77420 alive · /health 200 head=40e9f9e backend=pg pg=5434 · watchdog misses=0`；
  - 门禁总态与 G2 语义出自 Evaluator 独立复验 §6（`gates.mjs` → 7/8，head=c1d2d99）。

## 3. O2 · 措辞修正（±25% 内 → 同量级 + 绝对差）

- 目标句（两处同一句的副本）：
  - 改前: 「轮 2 vs 轮 3 加压级 wallMs ±25% 内」
  - 改后: 「轮 2 vs 轮 3 加压级 wallMs 同量级（个别子秒级阶段绝对差<100ms）」
- 落点:
  1. 仓内 `work/ledger-2026-11-29-M7-stress-closure.md` §2（随本分支入库）；
  2. Alma `work/m7-2026-11-29/07-P1-stress-summary-2026-11-29.md` §3（Evaluator O2 指名的摘要原件）。
- 未动项: 阶段 wallMs 数字表、18/18 判定、「无数量级漂移」实质结论，以及 Evaluator 复验账本原文（观察记录不改写）。
- 说明: dispatch §4 原文「若在同一文件」指 `docs/ci-gates.md`；O2 措辞实际落在 M7 收口账本与 07 摘要两处副本，均为 docs，一并对齐以免仓内仍留不严措辞。

## 4. 门禁实测（fail=0）

- 提交前: `node scripts/gates.mjs` → `FAIL · 7/8 门绿 · head=c1d2d99`（唯一红 G2：VERSION drift，冻结耦合）；证据 Alma `work/p2-2026-11-29/01-gates-precommit.txt`。
- 提交后: 同口径复跑一次（尾行与提交 sha 落 Alma `work/p2-2026-11-29/03-gates-postcommit.txt`）。
- fail=0 口径: G1 `tests=365 pass=361 fail=0 skipped=4`；G4 `verdict=PASS p2p=322 f2p=1`；G3/G5/G6/G7/G8 全绿；**G8 专项与对拍零差异**。

## 5. 红线自证

| 红线 | 实测 |
|---|---|
| 不碰代码逻辑 | diff 仅 `docs/ci-gates.md` + `work/` 账本；`core/` `scripts/` `dist/` 零改动 |
| 不碰 prod | 零重启、零重指、零写库；仅 G6 只读（`GET /health` + `Get-Process` + watchdog state 读取） |
| 不碰 PG | 全程零 PG 连接 |
| 不碰 secrets | 提交面新增行 secret 模式扫描 **SECRETS-HITS=0**；敏感路径 **SENSITIVE-PATHS=0**（`.env` / `data/` / `logs/` / `dist/` / `*.pem` / `*.key` 全零） |
| 不动 VERSION | `VERSION`=40e9f9e 未改（提交前后一致） |
| 不推 qr/main | 只推 `qr/feat/alma-native`；`qr/main` 未动，feat 相对 main 保持「0 N 未合 main」等 F3 成组口径 |
| 提交信息 | 标注 docs-only |

## 6. 遗留（不在本工单范围）

- G2 红的消红沿 M6 行路径，不在 P2 授权内（须下一 prod 窗口或 F3 合流窗口）。
- 退役件物理删除维持延后（Evaluator §8：双签未授予，`unsigned-delete` 门保持上膛）。

---
Developer 签署: P2 文档小债 **PASS**（O1 M7 行已登记 + O2 措辞已对齐；门禁 7/8 唯一红=G2 已登记冻结耦合；fail=0；secrets 0 命中；仅推 qr/feat）· Developer（Alma 托管专员）· 2026-11-29。
