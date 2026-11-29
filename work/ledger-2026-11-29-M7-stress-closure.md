# 收口账本 · M7 压测收口（PM 直接执行 · 2026-11-29 20:02–20:10 +0800）

- 执行者: Product Manager（Alma 托管专员）· 全权收口：P0 复核 + P1 三轮压测 + Evaluator 派发
- 对象: `feat/alma-native` @ cc957fb（本账本与 r2 巡检账本随收口提交）· 套件 `scripts/stress-newchain.mjs`
- 口径: 压测前冻结（Alma 工作区 `work/m7-2026-11-29/05-M7-压测口径-2026-11-29.md`，含 ERRATUM-1：guardSelfTestsIntercepted=3×隔离阶段次数，smoke=3/full=6，抄写勘误非判据放松）
- **结论: PASS — P0 复核 6/6 绿 + P1 三轮 fail=0（3/3 verdict=PASS）→ 已派 Evaluator 独立复验**

## 1. P0 只读巡检复核（6/6，证据: Alma `work/m7-2026-11-29/06-P0-patrol-recheck-2026-11-29.txt`）

| 项 | 实测 | 判 |
|---|---|---|
| git clean | 跟踪文件零改动；1 未跟踪 = 本 r2 巡检账本（随本提交入库）；branch feat/alma-native；stash 0 | PASS |
| qr 同步 | feat cc957fb = qr/feat = ls-remote（0 0）；main 40e9f9e = qr/main 未动；qr/main...HEAD=0 2 未合 main；VERSION=40e9f9e | PASS |
| prod pid/head | pid 77420 单实例存活；/health 200 `head=40e9f9e` = VERSION = main 四源一致 | PASS |
| 面板 200 | 13/13 面 200（含 /router-board 全套 + /api/* + /api/ticket id=1,2） | PASS |
| watchdog | state `misses=0 lastStatus=up`；近 2 周期（19:57/20:02）CHECK up http=200 procs=1 pid=77420 action=none head=40e9f9e | PASS |
| PG 一致 | 投影交叉对拍全自洽：tickets_open=2 ⇄ ops.tickets=2；events 2 ⇄ 逐票 1+1；guards=0/halted=false；claims ok checked=2 三查空；seats 5 ⇄ registry 5；settings.updated_at 2026-11-24T11:14:51.432Z 未漂移（零直连 SQL/零 secrets） | PASS |

- 观察 2 条（不改判）：/api/route 探针在 volatile 内存环记路由评估条目（零持久化）；`/` 的 spans_24h 计数为 24h 滑窗口径。

## 2. P1 三轮隔离压测（fail=0，证据: Alma `07-P1-stress-summary-2026-11-29.md` + `work/stress-newchain/m7-close-r*/evidence.json`）

| 轮 | 模式 | verdict | failCount | 阶段 | guardSelfTests | guardViolations | pgUrlSet/backend |
|---|---|---|---|---|---|---|---|
| 1 | smoke | PASS | 0 | 9 | 3（ERRATUM-1） | [] | false/memory |
| 2 | full | PASS | 0 | 18 | 6 | [] | false/memory |
| 3 | full 复跑 | PASS | 0 | 18 | 6 | [] | false/memory |

- 量级（full 加压级）：双写 300 任务/1200 ops；影子 20,000 事件/60,001 records failures=0；readiness board 1,200 **parity diffs=0**；wakeup 50,000 enqueues/2,000 issues 公平序完整（firstRound=2,000）；lease 50,000 cycles 单赢家（winners=1/rejected=3）幂等拦；并发 2,000 任务×16 workers **doubleClaims=0**/auditOk；派发 400 任务×50 链×链长 8×roster 8×上限 2 双读模式 **peakPerAgent=2=上限**/peakGlobal=16。
- 稳定性：轮 2 vs 轮 3 加压级 wallMs 同量级（个别子秒级阶段绝对差<100ms），无数量级漂移，18/18 ×2 判定一致。
- 隔离红线自证：3 轮 guardViolations=[]；守卫三路径拦截+反向对照全命中；3931/PG 段黑名单硬编码不可 CLI 覆盖；HOME/TMP/shadow 全隔离；secrets 零接触。

## 3. 流程闭环

- Evaluator 独立复验派发单：Alma `work/dispatch-2026-11-29-M7-evaluator-reverify.md`（只读复跑 + 抽核 + 签字）。
- 红线遵守：fail=0 ✓；证据落 work/ ✓（本账本 + Alma 05/06/07 + stress 三轮目录）；**只推 qr/feat，qr/main 不同步**（保持未合 main，M7 不碰 prod 线）✓；异常即停未触发 ✓。

---
PM 签署: P0 6/6 · P1 3/3 fail=0 · M7 压测收口 PASS，待 Evaluator 复验签字后封账。
