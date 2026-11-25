#!/usr/bin/env node
// OWNER: FACTORY
// R6 端到端取证：6 结论稀疏互评（seed=20261123）＋ QUARE 3 类冲突检出（规则判定，不看答案表）＋ 回放链。
// 存储：RunStore（无 PG，禁止 docker）；只写 cache/lv3_work/r6_run/。
import fs from 'node:fs';
import path from 'node:path';
import { RunStore } from '../core/run-store.mjs';
import { normalizeClaimState, CLAIM_STATES } from '../core/claims.mjs';
import { REVIEW_SEED, buildSparseReviewPlan, detectConflicts, replayConclusion, CONFLICT_TYPES } from '../core/review.mjs';

const ROOT = 'D:/HermesData/cache/lv3_work/r6_run';
const DATA = path.join(ROOT, 'data');
const OUT = path.join(ROOT, 'r6_review_evidence.json');
fs.mkdirSync(ROOT, { recursive: true });
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const conclusions = [
  { conclusionId: 'C1', runId: 'run-1', seat: 'a', subject: 'router-exe', verdict: 'PASS', metrics: { exe_size: 87176192 } },
  { conclusionId: 'C2', runId: 'run-2', seat: 'b', subject: 'router-exe', verdict: 'FAIL', metrics: { exe_size: 87176192 } },
  { conclusionId: 'C3', runId: 'run-3', seat: 'c', subject: 'n8n-migration', verdict: 'PASS', metrics: { exe_size: '87,176,192' } },
  { conclusionId: 'C4', runId: 'run-4', seat: 'd', subject: 'n8n-migration', verdict: 'PASS', metrics: { exe_size: '87,197,696' } },
  { conclusionId: 'C5', runId: 'run-5', seat: 'e', subject: 'gateway', verdict: 'FAIL', failure: { phenomenon: 'gateway down', cause: 'config_error' } },
  { conclusionId: 'C6', runId: 'run-6', seat: 'f', subject: 'gateway', verdict: 'FAIL', failure: { phenomenon: 'gateway down', cause: 'endpoint_unreachable' } }
];

// 答案表只用于事后比对，检测器看不到它。
const expected = [
  { type: CONFLICT_TYPES.CONCLUSION_CONTRADICTION, pair: ['run-1', 'run-2'] },
  { type: CONFLICT_TYPES.DATA_CONFLICT, pair: ['run-3', 'run-4'] },
  { type: CONFLICT_TYPES.ATTRIBUTION_DIVERGENCE, pair: ['run-5', 'run-6'] }
];

const store = new RunStore({ root: DATA });
for (const c of conclusions) {
  store.create({ id: c.runId, title: `R6 ${c.conclusionId}`, owner: c.seat, state: 'running' });
  store.appendEvent(c.runId, { type: 'run.started', actor: 'router', payload: { conclusionId: c.conclusionId } });
  store.appendEvent(c.runId, { type: 'claim.updated', actor: 'scheduler', payload: { claim_state: normalizeClaimState({ status: 'in_progress' }) } });
  store.appendEvent(c.runId, { type: 'conclusion.emit', actor: c.seat, payload: { verdict: c.verdict, subject: c.subject } });
  store.update(c.runId, { state: 'done' }, { runId: c.runId, actor: c.seat });
}

const planA = buildSparseReviewPlan(conclusions, { seed: REVIEW_SEED });
const planB = buildSparseReviewPlan(conclusions, { seed: REVIEW_SEED });

const byRun = new Map(conclusions.map(c => [c.runId, c]));
const reviews = planA.edges.map((e, i) => ({
  reviewId: `R-${String(i + 1).padStart(2, '0')}`,
  subjectConclusionId: byRun.get(e.subject_run_id).conclusionId,
  reviewerRunId: e.reviewer_run_id,
  reviewerSeat: byRun.get(e.reviewer_run_id).seat,
  verdict: byRun.get(e.reviewer_run_id).verdict
}));

const found = detectConflicts(conclusions);
const sig = c => `${c.type}:${[...c.pair].sort().join('|')}`;
const expectedSig = new Set(expected.map(e => `${e.type}:${e.pair.slice().sort().join('|')}`));
const matched = found.conflicts.filter(c => expectedSig.has(sig(c)));
const falsePositives = found.conflicts.filter(c => !expectedSig.has(sig(c)));

const runs = conclusions.map(c => ({
  ...store.get(c.runId),
  events: store.events(c.runId)
}));
const chainA = replayConclusion({ conclusionId: 'C1', conclusions, reviews, runs });
const chainB = replayConclusion({ conclusionId: 'C1', conclusions, reviews, runs });

const checks = {
  edges_12: planA.edges.length === 12,
  full_30: planA.stats.full === 30,
  density_0_4: planA.stats.density === 0.4,
  sparse_plan_stable: planA.edges_sha16 === planB.edges_sha16,
  every_conclusion_reviewed: planA.stats.every_conclusion_reviewed === true,
  reviewer_load_in_range: planA.stats.reviewer_load_min === 2 && planA.stats.reviewer_load_max <= 3,
  no_self_reviews: planA.stats.self_reviews === 0,
  conflicts_3_of_3: matched.length === 3 && found.by_type.conclusion_contradiction === 1
    && found.by_type.data_conflict === 1 && found.by_type.attribution_divergence === 1,
  false_positives_zero: falsePositives.length === 0,
  replay_chain_complete: chainA.chain_complete === true && chainA.layers.length === 4,
  replay_stable: chainA.replay_sha16 === chainB.replay_sha16,
  run_events_readback: runs.every(r => r.events.length === 3 && r.events.every(e => e.runId === r.runId)),
  claims_five_states_reused: CLAIM_STATES.length === 5 && normalizeClaimState({ status: 'stalled' }) === 'STEALABLE'
};
const ok = Object.values(checks).every(Boolean);

const evidence = {
  at: new Date().toISOString(),
  spec: 'R6 review (D3=A) · no-docker',
  storage: 'RunStore(no PG)',
  zero_docker: true,
  seed: REVIEW_SEED,
  k: planA.k,
  plan: {
    edges: planA.edges,
    edges_count: planA.edges.length,
    full: planA.stats.full,
    density: planA.stats.density,
    coverage: {
      every_conclusion_reviewed: planA.stats.every_conclusion_reviewed,
      subject_load_min: planA.stats.subject_load_min,
      subject_load_max: planA.stats.subject_load_max,
      reviewer_load_min: planA.stats.reviewer_load_min,
      reviewer_load_max: planA.stats.reviewer_load_max,
      self_reviews: planA.stats.self_reviews
    },
    edges_sha16_run1: planA.edges_sha16,
    edges_sha16_run2: planB.edges_sha16
  },
  reviews,
  conflicts: {
    expected,
    detected: found.conflicts,
    detected_count: found.count,
    by_type: found.by_type,
    matched_expected: matched.map(c => ({ conflict_id: c.conflict_id, type: c.type, pair: c.pair, rule: c.rule, field: c.field })),
    false_positives: falsePositives.length
  },
  replay: {
    conclusion_id: 'C1',
    chain: chainA,
    replay_sha16_run1: chainA.replay_sha16,
    replay_sha16_run2: chainB.replay_sha16,
    identical: chainA.replay_sha16 === chainB.replay_sha16
  },
  readback: {
    runs: runs.map(r => ({ runId: r.runId, state: r.state, events: r.events.length })),
    all_consistent: runs.every(r => r.events.every(e => e.runId === r.runId))
  },
  checks,
  ok
};

fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  ok, out: OUT,
  edges: planA.edges.length, full: planA.stats.full, density: planA.stats.density,
  edges_sha16: planA.edges_sha16,
  conflicts: `${matched.length}/3`, false_positives: falsePositives.length,
  replay_complete: chainA.chain_complete, replay_sha16: chainA.replay_sha16,
  checks_failed: Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
}, null, 2));
process.exit(ok ? 0 : 1);
