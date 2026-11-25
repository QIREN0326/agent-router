// OWNER: FACTORY
// R6 评审层单测：稀疏拓扑（确定性/稀疏度/覆盖度）＋ QUARE 三类冲突（零误报）＋ 回放链完整性。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REVIEW_SEED, CONFLICT_TYPES, buildSparseReviewPlan, detectConflicts, replayConclusion, sha16
} from './review.mjs';

const conclusions6 = () => ([
  { conclusionId: 'C1', runId: 'run-1', seat: 'a', subject: 'router-exe', verdict: 'PASS', metrics: { exe_size: 87176192 } },
  { conclusionId: 'C2', runId: 'run-2', seat: 'b', subject: 'router-exe', verdict: 'FAIL', metrics: { exe_size: 87176192 } },
  { conclusionId: 'C3', runId: 'run-3', seat: 'c', subject: 'n8n-migration', verdict: 'PASS', metrics: { exe_size: '87,176,192' } },
  { conclusionId: 'C4', runId: 'run-4', seat: 'd', subject: 'n8n-migration', verdict: 'PASS', metrics: { exe_size: '87,197,696' } },
  { conclusionId: 'C5', runId: 'run-5', seat: 'e', subject: 'gateway', verdict: 'FAIL', failure: { phenomenon: 'gateway down', cause: 'config_error' } },
  { conclusionId: 'C6', runId: 'run-6', seat: 'f', subject: 'gateway', verdict: 'FAIL', failure: { phenomenon: 'gateway down', cause: 'endpoint_unreachable' } }
]);

const consistent6 = () => ([
  { conclusionId: 'K1', runId: 'rc-1', subject: 's', verdict: 'PASS', metrics: { size: 10 } },
  { conclusionId: 'K2', runId: 'rc-2', subject: 's', verdict: 'PASS', metrics: { size: '10' } },
  { conclusionId: 'K3', runId: 'rc-3', subject: 't', verdict: 'FAIL', failure: { phenomenon: 'p', cause: 'c' } },
  { conclusionId: 'K4', runId: 'rc-4', subject: 't', verdict: 'FAIL', failure: { phenomenon: 'p', cause: 'c' } },
  { conclusionId: 'K5', runId: 'rc-5', subject: 'u', verdict: 'PASS' },
  { conclusionId: 'K6', runId: 'rc-6', subject: 'u', verdict: 'PASS' }
]);

const reviewsFromPlan = (conclusions, plan) => {
  const byRun = new Map(conclusions.map(c => [c.runId, c]));
  return plan.edges.map((e, i) => ({
    reviewId: `R-${String(i + 1).padStart(2, '0')}`,
    subjectConclusionId: byRun.get(e.subject_run_id).conclusionId,
    reviewerRunId: e.reviewer_run_id,
    reviewerSeat: byRun.get(e.reviewer_run_id).seat,
    verdict: byRun.get(e.reviewer_run_id).verdict
  }));
};

test('稀疏拓扑：6 结论 k=2 → 边 12 / 全连接 30 / 密度 0.4，禁自评且每人评 2 个他人', () => {
  const plan = buildSparseReviewPlan(conclusions6(), { seed: REVIEW_SEED });
  assert.equal(plan.edges.length, 12);
  assert.equal(plan.stats.full, 30);
  assert.equal(plan.stats.density, 0.4);
  assert.equal(plan.stats.every_conclusion_reviewed, true);
  assert.equal(plan.stats.self_reviews, 0);
  assert.equal(plan.stats.subject_load_min, 2);
  assert.equal(plan.stats.subject_load_max, 2);
  assert.equal(plan.stats.reviewer_load_min, 2);
  assert.equal(plan.stats.reviewer_load_max, 2);
  assert.ok(plan.stats.reviewer_load_max <= 3);
});

test('稀疏拓扑：同 seed 两次边集 sha16 相同；换 seed 边集变化', () => {
  const a = buildSparseReviewPlan(conclusions6(), { seed: REVIEW_SEED });
  const b = buildSparseReviewPlan(conclusions6(), { seed: REVIEW_SEED });
  const c = buildSparseReviewPlan(conclusions6(), { seed: 7 });
  assert.equal(a.edges_sha16, b.edges_sha16);
  assert.match(a.edges_sha16, /^[0-9a-f]{16}$/);
  assert.notEqual(a.edges_sha16, c.edges_sha16);
});

test('稀疏拓扑：非法入参显式报错（重复 runId / k 越界 / 结论太少）', () => {
  assert.throws(() => buildSparseReviewPlan([{ runId: 'x' }, { runId: 'x' }]), /runId 重复/);
  assert.throws(() => buildSparseReviewPlan(conclusions6(), { k: 6 }), /1 ≤ k/);
  assert.throws(() => buildSparseReviewPlan([{ runId: 'only' }]), /至少 2 条/);
});

test('QUARE：预埋 3 类冲突全部检出（1/1/1），无额外汇总', () => {
  const out = detectConflicts(conclusions6());
  assert.equal(out.count, 3);
  assert.deepEqual(out.by_type, {
    conclusion_contradiction: 1,
    data_conflict: 1,
    attribution_divergence: 1
  });
  const byType = Object.fromEntries(out.conflicts.map(c => [c.type, c]));
  assert.deepEqual(byType[CONFLICT_TYPES.CONCLUSION_CONTRADICTION].pair, ['run-1', 'run-2']);
  assert.equal(byType[CONFLICT_TYPES.CONCLUSION_CONTRADICTION].field, 'verdict');
  assert.deepEqual(byType[CONFLICT_TYPES.DATA_CONFLICT].pair, ['run-3', 'run-4']);
  assert.equal(byType[CONFLICT_TYPES.DATA_CONFLICT].field, 'metrics.exe_size');
  assert.deepEqual(byType[CONFLICT_TYPES.ATTRIBUTION_DIVERGENCE].pair, ['run-5', 'run-6']);
  assert.equal(byType[CONFLICT_TYPES.ATTRIBUTION_DIVERGENCE].field, 'failure.cause');
  for (const c of out.conflicts) {
    assert.match(c.conflict_id, /^Q-\d{2}$/);
    assert.ok(c.rule && c.reason && c.conclusion_ids.every(Boolean));
  }
});

test('QUARE：一致数据集零冲突（零误报）', () => {
  const out = detectConflicts(consistent6());
  assert.equal(out.count, 0);
  assert.deepEqual(out.conflicts, []);
});

test('回放链：结论→评审→run→事件四层齐全，链哈希可重放', () => {
  const conclusions = conclusions6();
  const plan = buildSparseReviewPlan(conclusions, { seed: REVIEW_SEED });
  const reviews = reviewsFromPlan(conclusions, plan);
  const runs = conclusions.map(c => ({
    runId: c.runId, state: 'done',
    events: [
      { seq: 1, type: 'run.started', at: '2026-11-23T00:00:00.000Z', payload: { runId: c.runId } },
      { seq: 2, type: 'conclusion.emit', at: '2026-11-23T00:00:01.000Z', payload: { verdict: c.verdict } }
    ]
  }));
  const a = replayConclusion({ conclusionId: 'C1', conclusions, reviews, runs });
  const b = replayConclusion({ conclusionId: 'C1', conclusions, reviews, runs });
  assert.equal(a.chain_complete, true);
  assert.equal(a.layers.length, 4);
  assert.ok(a.reviews.length >= 2);
  assert.ok(a.reviews.every(r => r.review_id && r.reviewer_seat && r.reviewer_run_id));
  assert.equal(a.run.run_id, 'run-1');
  assert.deepEqual(a.run.events.map(e => e.seq), [1, 2]);
  assert.equal(a.replay_sha16, b.replay_sha16);
});

test('回放链：缺结论/缺评审时显式失败', () => {
  assert.throws(() => replayConclusion({ conclusionId: 'NOPE', conclusions: conclusions6(), reviews: [], runs: [] }), /结论不存在/);
  const chain = replayConclusion({
    conclusionId: 'C1', conclusions: conclusions6(), reviews: [],
    runs: [{ runId: 'run-1', state: 'done', events: [{ seq: 1, type: 'x' }] }]
  });
  assert.equal(chain.chain_complete, false);
  assert.equal(chain.reviews.length, 0);
});
