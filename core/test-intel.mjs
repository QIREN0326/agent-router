// OWNER: FACTORY
// R4 智能层单测：意图分类 / affinity / UCB bandit / 拓扑 / 统计口径 / 校准门 / 流水线 / PG 形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INTENT_CLASSES, classifyIntent, makeRng, AffinityStore, ArmRegistry, Bandit, TopologyRecorder,
  IntelRouter, wilson, mcnemarExact, twoProportionP, bootstrapDeltaCI, calibrateArm,
  oneSidedBinomialAtLeast, PgIntelStore, hashSeed
} from './intel.mjs';

const armsOf = (ids = ['local', 'dispatch', 'direct']) => new ArmRegistry({ arms: ids.map(id => ({ id, kind: id })) });

test('意图分类：五类可判，未知文本回落 general', () => {
  assert.equal(classifyIntent('修 bug：登录接口 500 报错').intent, 'code');
  assert.equal(classifyIntent('页面 布局 样式 css 调整').intent, 'page');
  assert.equal(classifyIntent('代码 评审 与 质量 审计').intent, 'review');
  assert.equal(classifyIntent('一句话 总结 这段 摘要').intent, 'quick');
  assert.equal(classifyIntent('调研 方案 与 设计 文档').intent, 'general');
  const unknown = classifyIntent('zzz qqq');
  assert.equal(unknown.intent, 'general');
  assert.equal(unknown.confidence, 0);
  assert.equal(unknown.classifier, 'rules/v1');
});

test('意图分类：确定性 + 返回命中词与分数', () => {
  const a = classifyIntent('refactor 支付函数 并 补 测试');
  const b = classifyIntent('refactor 支付函数 并 补 测试');
  assert.deepEqual(a, b);
  assert.equal(a.intent, 'code');
  assert.ok(a.matched.some(m => m.keyword === 'refactor'));
  assert.ok(Object.keys(a.scores).length === INTENT_CLASSES.length);
  assert.ok(a.confidence > 0 && a.confidence <= 1);
});

test('affinity：同意图粘滞；跨意图不串；失败清除；TTL 过期', () => {
  let clock = 1_000_000;
  const aff = new AffinityStore({ ttlMs: 1000, now: () => clock });
  aff.recordWin('s1', 'code', 'local');
  assert.equal(aff.get('s1', 'code').arm, 'local');
  assert.equal(aff.get('s1', 'page'), null);
  assert.equal(aff.get('s2', 'code'), null);
  aff.recordFail('s1', 'code', 'local');
  assert.equal(aff.get('s1', 'code'), null);
  aff.recordWin('s1', 'code', 'dispatch');
  clock += 2000;
  assert.equal(aff.get('s1', 'code'), null);
});

test('bandit：先覆盖未探索臂，再按胜率利用；种子可复算', () => {
  const b1 = new Bandit({ rng: makeRng(42) });
  const seen = new Set();
  for (let i = 0; i < 9 && seen.size < 3; i++) {
    const pick = b1.choose({ intent: 'code', arms: ['local', 'dispatch', 'direct'] });
    seen.add(pick);
    b1.update({ intent: 'code', arm: pick, win: false });
  }
  assert.equal(seen.size, 3);
  b1.stats.clear();
  b1.update({ intent: 'code', arm: 'local', win: false });
  b1.update({ intent: 'code', arm: 'dispatch', win: true });
  b1.update({ intent: 'code', arm: 'direct', win: false });
  assert.equal(b1.choose({ intent: 'code', arms: ['local', 'dispatch', 'direct'] }), 'dispatch');
  const a3 = ['local', 'dispatch', 'direct'];
  const firstThree = b => [0, 1, 2].map(() => b.choose({ intent: 'code', arms: a3 }));
  assert.deepEqual(firstThree(new Bandit({ rng: makeRng(42) })), firstThree(new Bandit({ rng: makeRng(42) })));
  assert.deepEqual(b1.snapshot(['code']), { 'code::local': { n: 1, wins: 0, rate: 0 }, 'code::dispatch': { n: 1, wins: 1, rate: 1 }, 'code::direct': { n: 1, wins: 0, rate: 0 } });
});

test('bandit：按意图独立计数，不互相污染', () => {
  const b = new Bandit({ rng: makeRng(3) });
  b.update({ intent: 'code', arm: 'dispatch', win: true });
  b.update({ intent: 'page', arm: 'local', win: true });
  assert.deepEqual(b.peek('code', 'dispatch'), { n: 1, wins: 1, rate: 1 });
  assert.deepEqual(b.peek('page', 'dispatch'), { n: 0, wins: 0, rate: null });
  assert.deepEqual(b.peek('page', 'local').wins, 1);
});

test('臂注册表：默认未校准且关闭；测量开关留痕；calibrate 只转正达标臂', () => {
  const reg = armsOf();
  assert.deepEqual(reg.gate().map(g => [g.id, g.enabled, g.calibrated]), [['local', false, false], ['dispatch', false, false], ['direct', false, false]]);
  reg.enableForMeasurement('local');
  assert.equal(reg.get('local').provisional, true);
  reg.applyCalibration([
    { arm: 'local', enabled: true, reason: 'ci-low>baseline+margin' },
    { arm: 'dispatch', enabled: false, reason: 'below-baseline' },
    { arm: 'direct', enabled: false, reason: 'insufficient-trials' }
  ]);
  const gate = reg.gate();
  assert.deepEqual(gate.map(g => [g.id, g.enabled, g.calibrated]), [['local', true, true], ['dispatch', false, true], ['direct', false, true]]);
  assert.match(gate.find(g => g.id === 'dispatch').reason, /calibrated_fail/);
  assert.throws(() => reg.setEnabled('nope', true), /未知臂/);
});

test('拓扑：按 orderId 去重合并、字段齐全、可按意图过滤', () => {
  const topo = new TopologyRecorder();
  topo.record({ orderId: 'o1', intent: 'code', chosenArm: 'dispatch', candidates: ['local', 'dispatch'], reason: { mode: 'bandit' } });
  topo.record({ orderId: 'o2', intent: 'page', chosenArm: 'local', candidates: ['local'], win: true, latencyMs: 12 });
  topo.record({ orderId: 'o1', intent: 'code', chosenArm: 'dispatch', reason: { observed: true }, win: false });
  assert.equal(topo.rows.length, 2);
  const o1 = topo.rows.find(r => r.orderId === 'o1');
  assert.equal(o1.win, false);
  assert.equal(o1.reason.mode, 'bandit');
  assert.equal(o1.reason.observed, true);
  assert.equal(topo.byIntent('page').length, 1);
});

test('统计：Wilson 区间、单侧 z、McNemar、bootstrap Δ', () => {
  const w = wilson(5, 10);
  assert.ok(w.low < 0.5 && w.high > 0.5);
  assert.equal(wilson(0, 10).low, 0);
  assert.ok(wilson(10, 10).low > 0.7);
  assert.ok(twoProportionP({ wins1: 40, n1: 50, wins2: 30, n2: 50 }) < 0.05);
  assert.ok(twoProportionP({ wins1: 30, n1: 50, wins2: 30, n2: 50 }) > 0.4);
  const m = mcnemarExact({ b: 10, c: 2 });
  assert.ok(m.pValue < 0.05);
  assert.equal(mcnemarExact({ b: 0, c: 0 }).pValue, 1);
  const pairs = [{ policy: 1, baseline: 0 }, { policy: 1, baseline: 0 }, { policy: 0, baseline: 0 }, { policy: 1, baseline: 1 }];
  const ci = bootstrapDeltaCI(pairs, { iters: 2000, seed: 1 });
  assert.equal(ci.delta, 0.5);
  assert.ok(ci.low >= 0);
  assert.ok(ci.high >= 0.5);
});

test('校准门：CI 下界高于基线才 enabled；数据不足一律关闭', () => {
  const win = calibrateArm({ arm: 'dispatch', wins: 18, trials: 20, baseline: 0.6 });
  assert.equal(win.enabled, true);
  assert.ok(win.ciLow > 0.6);
  const lose = calibrateArm({ arm: 'direct', wins: 6, trials: 20, baseline: 0.6 });
  assert.equal(lose.enabled, false);
  assert.match(lose.reason, /below-baseline|ci-not-separated/);
  const few = calibrateArm({ arm: 'x', wins: 5, trials: 5, baseline: 0.2, minTrials: 8 });
  assert.equal(few.enabled, false);
  assert.equal(few.reason, 'insufficient-trials');
  assert.ok(oneSidedBinomialAtLeast(18, 20, 0.6) < 0.05);
});

test('流水线：候选显式传入（校准前也可实验）；观察写回 bandit/affinity/拓扑', () => {
  const reg = armsOf(['local', 'dispatch', 'direct', 'ext-cowork']);
  assert.equal(reg.gate().filter(g => g.enabled).length, 0);
  const router = new IntelRouter({ arms: reg, rng: makeRng(9) });
  const r1 = router.route({ orderId: 'o1', task: '修 bug 报错', session: 's', candidates: ['local', 'dispatch', 'direct'] });
  assert.equal(r1.intent, 'code');
  assert.ok(['local', 'dispatch', 'direct'].includes(r1.chosenArm));
  router.observe({ orderId: 'o1', intent: r1.intent, arm: r1.chosenArm, win: true, session: 's', candidates: r1.candidates });
  const r2 = router.route({ orderId: 'o2', task: '修 bug 报错', session: 's', candidates: ['local', 'dispatch', 'direct'] });
  assert.equal(r2.chosenArm, r1.chosenArm); // affinity 粘滞
  assert.equal(r2.reason.mode, 'affinity');
  assert.equal(router.topology.rows.length, 2);
  assert.throws(() => router.route({ orderId: 'o3', candidates: [] }), /无可用臂/);
});

test('PG 落库：DDL 幂等 + 拓扑/校准 UPSERT 形状（假 pool）', async () => {
  const calls = [];
  const pool = { query: async (text, params) => { calls.push({ text, params }); return { rows: [] }; } };
  const store = new PgIntelStore({ pool });
  await store.applySchema();
  assert.ok(calls.some(c => /CREATE TABLE IF NOT EXISTS router_intel_topology/.test(c.text)));
  assert.ok(calls.some(c => /CREATE TABLE IF NOT EXISTS router_arm_calibration/.test(c.text)));
  await store.saveTopology([{ orderId: 'o1', intent: 'code', strategy: 'affinity+bandit', chosenArm: 'dispatch', candidates: ['local', 'dispatch'], reason: { mode: 'bandit' }, win: true, latencyMs: 9, seed: 1 }]);
  const ins = calls.find(c => /INSERT INTO router_intel_topology/.test(c.text));
  assert.ok(ins);
  assert.equal(ins.params[0], 'o1');
  assert.equal(ins.params[6], true);
  await store.saveCalibration([{ arm: 'dispatch', trials: 20, wins: 18, winRate: 0.9, baseline: 0.6, delta: 0.3, ciLow: 0.75, ciHigh: 0.97, pValue: 0.002, enabled: true, reason: 'ci-low>baseline+margin' }]);
  assert.ok(calls.some(c => /INSERT INTO router_arm_calibration/.test(c.text)));
});

test('hashSeed：确定性且不同输入不同种子', () => {
  assert.equal(hashSeed('o1', 'local'), hashSeed('o1', 'local'));
  assert.notEqual(hashSeed('o1', 'local'), hashSeed('o1', 'dispatch'));
  assert.ok(hashSeed('o1', 'local') >= 0);
});
