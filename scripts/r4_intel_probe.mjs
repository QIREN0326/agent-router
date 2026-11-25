#!/usr/bin/env node
// R4 智能层 50 单校准取证（一次性 PG 5433）：
//   意图路由（规则分类器）→ affinity + UCB bandit（local/dispatch/direct 三臂）→ 执行拓扑落库
//   → 校准门（Wilson 下界 > 基线 + margin 才 enabled）。
// 统计口径：单侧两项比例 z、McNemar 精确、配对 bootstrap 95% CI、Wilson 95% CI。
// 真调次数：0（本探针用确定性隐藏成功概率的离线 oracle；不消耗 API，不读任何密钥）。
// 用法：ROUTER_PG_URL=postgres://... node scripts/r4_intel_probe.mjs [--out <json>] [--orders 50] [--seed 20261123]
import fs from 'node:fs';
import path from 'node:path';
import pgPkg from 'pg';
import {
  INTENT_CLASSES, classifyIntent, makeRng, hashSeed, ArmRegistry, Bandit, AffinityStore,
  TopologyRecorder, IntelRouter, PgIntelStore, calibrateArm, wilson, mcnemarExact,
  twoProportionP, bootstrapDeltaCI
} from '../core/intel.mjs';
import { PgGovernanceStore } from '../core/governance.mjs';

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PGURL = process.env.ROUTER_PG_URL;
if (!PGURL) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const N = Math.max(6, Number(opt('orders', 50)));
const SEED = Number(opt('seed', 20261123));
const RUN_DIR = 'D:/HermesData/cache/lv3_work/r4_run';
fs.mkdirSync(RUN_DIR, { recursive: true });
const OUT = opt('out', path.join(RUN_DIR, 'r4_intel_evidence.json'));

// 三臂（+1 个从不校准的实验臂，用于证明「未达标默认关闭」）
const CORE = ['local', 'dispatch', 'direct'];
const ARMS = [
  { id: 'local', kind: 'local-seat', description: '本地席位（intent→seat: kilo/opencode/cline/pi）' },
  { id: 'dispatch', kind: 'dispatch', description: 'B 路线 dispatch（127.0.0.1:23004，deepseek-v4-pro/type=custom）' },
  { id: 'direct', kind: 'direct-provider', description: '直连 provider（不经 dispatch 中间层）' },
  { id: 'ext-cowork', kind: 'external', description: '外部协作端点（实验臂，未校准）' }
];

// 隐藏真实成功概率（offline oracle）：体现「各臂在不同意图上的专长」
const TRUE_P = {
  code: { local: 0.45, dispatch: 0.90, direct: 0.60 },
  page: { local: 0.88, dispatch: 0.60, direct: 0.45 },
  review: { local: 0.85, dispatch: 0.55, direct: 0.50 },
  quick: { local: 0.90, dispatch: 0.55, direct: 0.40 },
  general: { local: 0.55, dispatch: 0.88, direct: 0.60 }
};
const LATENCY = { local: 1600, dispatch: 900, direct: 650 };

const TASKS = {
  code: ['修 bug：登录接口 500 报错', '重构 支付函数 实现 幂等', '补 测试 覆盖 边界', '实现 分页 查询 接口', 'debug 内存泄漏 异常'],
  page: ['页面 布局 调整 css', '前端 组件 样式 对齐', 'ui 交互 细节 打磨', '响应式 布局 断点修复', '表单 页面 校验 提示'],
  review: ['代码 评审 安全 与 质量', '复核 验收 报告 结论', '审计 变更 影响面', 'review 依赖 升级 风险', '质量 走查 与 回归 清单'],
  quick: ['一句话 总结 这段 摘要', '快速 翻译 为 英文', '简短 回复 是或否', '摘要 三行 以内', 'quick summary of changelog'],
  general: ['调研 方案 与 取舍 分析', '设计 文档 结构 建议', '制定 计划 与 里程碑', '分析 指标 口径 与 报表', 'plan 下一阶段 路线']
};

// 组合 50 单：每意图均匀 10 单（N 可调）
const ORDERS = [];
{
  const per = Math.floor(N / INTENT_CLASSES.length);
  let k = 0;
  for (const intent of INTENT_CLASSES) {
    const pool = TASKS[intent];
    for (let i = 0; i < per; i++) {
      k++;
      ORDERS.push({ id: `O${String(k).padStart(3, '0')}`, label: intent, task: pool[i % pool.length] });
    }
  }
}

const p = (intent, arm) => TRUE_P[intent][arm];
const outcome = (order, arm) => makeRng(hashSeed(order.id, arm))() < p(order.label, arm);
const latencyOf = (order, arm) => LATENCY[arm] + (hashSeed(order.id, arm, 'lat') % 120);

// ── PG 准备 ────────────────────────────────────────────────────────────────
const pool = new pgPkg.Pool({ connectionString: PGURL, max: 4 });
await pool.query(fs.readFileSync(new URL('./r1_schema.sql', import.meta.url), 'utf8'));
const govStore = new PgGovernanceStore({ pool, logger: () => {} });
await govStore.applySchema(); // 沿用治理列
const store = new PgIntelStore({ pool });
await store.applySchema();
await pool.query('TRUNCATE router_intel_topology, router_arm_calibration');

// ── 校准前门禁（应全部关闭）───────────────────────────────────────────────
const registry = new ArmRegistry({ arms: ARMS });
const gateBefore = registry.gate();

// ── 50 单在线实验：规则分类 → affinity → UCB → 观察 ──────────────────────
const bandit = new Bandit({ rng: makeRng(SEED) });
const affinity = new AffinityStore();
const topology = new TopologyRecorder({ store });
const router = new IntelRouter({ arms: registry, bandit, affinity, topology, rng: makeRng(SEED + 1) });
const trace = [];
let classifierHits = 0;
for (const order of ORDERS) {
  const r = router.route({ orderId: order.id, task: order.task, session: 'r4-session', candidates: CORE });
  const win = outcome(order, r.chosenArm);
  router.observe({ orderId: order.id, intent: r.intent, arm: r.chosenArm, win, session: 'r4-session', latencyMs: latencyOf(order, r.chosenArm), candidates: CORE });
  if (r.intent === order.label) classifierHits++;
  trace.push({ orderId: order.id, label: order.label, classified: r.intent, arm: r.chosenArm, mode: r.reason.mode, win });
}

// ── 基线：同一批订单，随机（均匀）与轮询 ──────────────────────────────────
const rngBase = makeRng(SEED + 2);
const baselineRandom = ORDERS.map(o => {
  const arm = CORE[Math.floor(rngBase() * CORE.length) % CORE.length];
  return { orderId: o.id, arm, win: outcome(o, arm) };
});
const baselineRR = ORDERS.map((o, i) => {
  const arm = CORE[i % CORE.length];
  return { orderId: o.id, arm, win: outcome(o, arm) };
});
const oracle = ORDERS.map(o => ({ orderId: o.id, win: CORE.some(a => outcome(o, a)) }));

const sum = rows => rows.reduce((n, r) => n + (r.win ? 1 : 0), 0);
const policyWins = sum(trace);
const randomWins = sum(baselineRandom);
const rrWins = sum(baselineRR);
const n = ORDERS.length;

const pairsRandom = ORDERS.map(o => {
  const pol = trace.find(t => t.orderId === o.id).win ? 1 : 0;
  const base = baselineRandom.find(t => t.orderId === o.id).win ? 1 : 0;
  return { policy: pol, baseline: base };
});
const b = pairsRandom.filter(x => x.policy && !x.baseline).length;
const c = pairsRandom.filter(x => !x.policy && x.baseline).length;
const mcnemar = mcnemarExact({ b, c });
const boot = bootstrapDeltaCI(pairsRandom, { iters: 4000, seed: SEED + 3 });
const pRandom = twoProportionP({ wins1: policyWins, n1: n, wins2: randomWins, n2: n });
const policyCi = wilson(policyWins, n);
const randomCi = wilson(randomWins, n);
const rrCi = wilson(rrWins, n);
const delta = policyWins / n - randomWins / n;

// ── 校准：按实际被选中的订单评估每臂 vs 随机基线（同批订单三臂反事实均值）──
const pulls = {};
for (const t of trace) (pulls[t.arm] = pulls[t.arm] || []).push(t);
const calibration = CORE.map(arm => {
  const got = pulls[arm] || [];
  const wins = got.filter(t => t.win).length;
  const baselineForArm = got.length
    ? got.reduce((s, t) => {
      const o = ORDERS.find(x => x.id === t.orderId);
      return s + CORE.reduce((a, a2) => a + (outcome(o, a2) ? 1 : 0), 0) / CORE.length;
    }, 0) / got.length
    : 0.5;
  return calibrateArm({ arm, wins, trials: got.length, baseline: baselineForArm, margin: 0.02, minTrials: 8 });
});
const extCal = calibrateArm({ arm: 'ext-cowork', wins: 0, trials: 0, baseline: 0.6, minTrials: 8 });
const calibrationRows = [...calibration, extCal];
const gateAfter = registry.applyCalibration(calibration);
const gateExt = registry.gate().find(g => g.id === 'ext-cowork');

// ── 落库 ──────────────────────────────────────────────────────────────────
const topoRows = topology.rows.map(r => ({ ...r, seed: SEED }));
await store.saveTopology(topoRows);
await store.saveCalibration(calibration);
// 实验臂（从未校准）也入档：enabled=false / calibrated=false，门禁可查
await pool.query(
  `INSERT INTO router_arm_calibration (arm, trials, wins, win_rate, baseline, delta, ci_low, ci_high, p_value, enabled, calibrated, reason)
   VALUES ('ext-cowork',0,0,0,0.6,0,0,1,1,false,false,'uncalibrated')
   ON CONFLICT (arm) DO UPDATE SET enabled=false, calibrated=false, reason='uncalibrated', calibrated_at=now()`);
const dbGate = await store.readGate();
const dbTopologyCount = (await pool.query('SELECT count(*)::int AS n FROM router_intel_topology')).rows[0].n;
const dbTopology = await store.readTopology(n + 10);
const dbIntents = Object.fromEntries((await pool.query('SELECT intent, count(*)::int AS n FROM router_intel_topology GROUP BY intent ORDER BY intent')).rows.map(r => [r.intent, r.n]));

// ── 判定 ──────────────────────────────────────────────────────────────────
const checks = {
  classifier: {
    ok: classifierHits === n,
    accuracy: `${classifierHits}/${n}`,
    note: '规则分类器（确定性；不依赖模型/密钥；模型分类器可注入替换）'
  },
  improvement: {
    ok: delta > 0 && policyWins >= randomWins && policyWins >= rrWins,
    orders: n,
    policy: { wins: policyWins, rate: Number((policyWins / n).toFixed(4)), ci95: [Number(policyCi.low.toFixed(4)), Number(policyCi.high.toFixed(4))] },
    randomBaseline: { wins: randomWins, rate: Number((randomWins / n).toFixed(4)), ci95: [Number(randomCi.low.toFixed(4)), Number(randomCi.high.toFixed(4))] },
    roundRobinBaseline: { wins: rrWins, rate: Number((rrWins / n).toFixed(4)), ci95: [Number(rrCi.low.toFixed(4)), Number(rrCi.high.toFixed(4))] },
    delta: {
      vsRandom: Number(delta.toFixed(4)),
      vsRoundRobin: Number((policyWins / n - rrWins / n).toFixed(4)),
      bootstrap95: [boot.low, boot.high],
      mcnemar: { b, c, pValue: mcnemar.pValue },
      twoProportionP: pRandom
    },
    significanceRecorded: boot.low > 0 || mcnemar.pValue < 0.05 || pRandom < 0.05,
    oracle: { wins: sum(oracle), rate: Number((sum(oracle) / n).toFixed(4)) }
  },
  calibrationGate: {
    ok: gateBefore.every(g => g.enabled === false && g.calibrated === false)
      && calibrationRows.some(r => r.arm !== 'ext-cowork' && r.enabled === true)
      && calibrationRows.some(r => r.arm !== 'ext-cowork' && r.enabled === false)
      && gateExt.enabled === false && gateExt.calibrated === false
      && dbGate.filter(g => g.enabled).length === calibrationRows.filter(r => r.enabled).length,
    beforeCalibration: gateBefore,
    afterCalibration: gateAfter,
    armResults: calibrationRows,
    dbGate,
    note: '校准前全部 enabled:false；校准后仅 CI 下界 > 基线+0.02 且样本 >=8 的臂转正；ext-cowork 未校准永远关闭'
  },
  topology: {
    ok: dbTopologyCount === n && Object.values(dbIntents).reduce((a, x) => a + x, 0) === n,
    rows: dbTopologyCount,
    intents: dbIntents,
    sample: dbTopology.slice(0, 3)
  }
};
const ok = Object.values(checks).every(c => c.ok);
const evidence = {
  at: new Date().toISOString(),
  env: { pg: '127.0.0.1:5433 一次性隔离实例', seed: SEED, orders: n, real_llm_calls: 0, note: 'offline oracle（确定性隐藏成功概率）；未读取任何密钥' },
  config: { arms: ARMS, trueProbabilities: TRUE_P, latencyBaseMs: LATENCY, classifier: 'rules/v1', strategy: 'affinity+bandit(UCB1)' },
  checks,
  ok,
  trace,
  baselines: { random: baselineRandom, roundRobin: baselineRR },
  bandit: bandit.snapshot(),
  affinity: affinity.snapshot()
};
fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({
  ok,
  orders: n,
  policy: `${policyWins}/${n} (${(policyWins / n * 100).toFixed(1)}%)`,
  random: `${randomWins}/${n} (${(randomWins / n * 100).toFixed(1)}%)`,
  roundRobin: `${rrWins}/${n}`,
  delta: Number(delta.toFixed(4)),
  ci95: [boot.low, boot.high],
  mcnemarP: mcnemar.pValue,
  twoPropP: pRandom,
  enabledArms: calibrationRows.filter(r => r.enabled).map(r => r.arm),
  disabledArms: calibrationRows.filter(r => !r.enabled).map(r => r.arm),
  topologyRows: dbTopologyCount,
  out: OUT
}, null, 2));
await pool.end().catch(() => {});
process.exit(ok ? 0 : 1);
