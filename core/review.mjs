// OWNER: FACTORY
// R6 评审层：稀疏评审拓扑（确定性采样，非全连接）＋ QUARE 冲突检测（规则判定，不看答案表）＋ 结论回放链。
// 纯函数：不落盘、不发网络请求；run/event 数据由调用方注入（探针用 RunStore，单测用内存对象）。
// 约束：与 core/intel.mjs 共用确定性 rng / seed 哈希，保证同 seed 可复算。
import crypto from 'node:crypto';
import { makeRng, hashSeed } from './intel.mjs';

export const REVIEW_SEED = 20261123;
export const REVIEW_K = 2;

export const CONFLICT_TYPES = Object.freeze({
  CONCLUSION_CONTRADICTION: 'conclusion_contradiction',
  DATA_CONFLICT: 'data_conflict',
  ATTRIBUTION_DIVERGENCE: 'attribution_divergence'
});

/** 稳定 16 位哈希：边缘/链条比对用。 */
export function sha16(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

function seededShuffle(items, seed) {
  const rng = makeRng(seed);
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * 稀疏评审拓扑：每个结论被 k 个他人评审；被评者与评审者都按 seed 打乱成环，取环上后 k 位。
 * 6 个结论 + k=2 → 边 12，全连接 30，密度 0.4；每个评审者恰好评 2 个他人（禁自评）。
 */
export function buildSparseReviewPlan(conclusions, { seed = REVIEW_SEED, k = REVIEW_K } = {}) {
  if (!Array.isArray(conclusions) || conclusions.length < 2) throw new Error('conclusions 至少 2 条');
  const ids = conclusions.map(c => c.runId);
  if (new Set(ids).size !== ids.length) throw new Error('runId 重复');
  if (k < 1 || k >= ids.length) throw new Error('k 必须满足 1 ≤ k < 结论数');
  const order = seededShuffle(ids, seed);
  const n = order.length;
  const edges = [];
  for (let p = 0; p < n; p += 1) {
    const subject = order[p];
    for (let step = 1; step <= k; step += 1) {
      const reviewer = order[(p + step) % n];
      edges.push({ edge_id: `E-${subject}-${reviewer}`, subject_run_id: subject, reviewer_run_id: reviewer });
    }
  }
  edges.sort((a, b) => (a.subject_run_id + '\u0000' + a.reviewer_run_id).localeCompare(b.subject_run_id + '\u0000' + b.reviewer_run_id));
  const perSubject = new Map();
  const perReviewer = new Map();
  for (const e of edges) {
    perSubject.set(e.subject_run_id, (perSubject.get(e.subject_run_id) || 0) + 1);
    perReviewer.set(e.reviewer_run_id, (perReviewer.get(e.reviewer_run_id) || 0) + 1);
  }
  const loads = [...perReviewer.values()];
  const full = n * (n - 1);
  const stats = {
    conclusions: n,
    k,
    edges: edges.length,
    full,
    density: Number((edges.length / full).toFixed(4)),
    every_conclusion_reviewed: [...perSubject.values()].every(v => v >= k),
    subject_load_min: Math.min(...perSubject.values()),
    subject_load_max: Math.max(...perSubject.values()),
    reviewer_load_min: Math.min(...loads),
    reviewer_load_max: Math.max(...loads),
    self_reviews: edges.filter(e => e.subject_run_id === e.reviewer_run_id).length
  };
  return {
    seed,
    k,
    edges,
    stats,
    edges_sha16: sha16(edges.map(e => `${e.reviewer_run_id}>${e.subject_run_id}`).sort().join('|')),
    seed_hash: hashSeed('r6-review', seed)
  };
}

const normNumber = value => {
  const s = String(value ?? '').replace(/[,\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null;
};

/**
 * QUARE 冲突检测：只看结论字段，不用答案表。
 * C1 同目标结论极性相反（verdict）；C2 同目标同字段数值不一致；C3 同现象归因不同。
 */
export function detectConflicts(conclusions) {
  if (!Array.isArray(conclusions)) throw new Error('conclusions 必须是数组');
  const bySubject = new Map();
  for (const c of conclusions) {
    const subject = String(c.subject ?? c.runId);
    if (!bySubject.has(subject)) bySubject.set(subject, []);
    bySubject.get(subject).push(c);
  }
  const conflicts = [];
  let seq = 0;
  const push = (type, rule, field, a, b, reason) => {
    seq += 1;
    conflicts.push({
      conflict_id: `Q-${String(seq).padStart(2, '0')}`,
      type,
      rule,
      field,
      pair: [a.runId, b.runId],
      conclusion_ids: [a.conclusionId, b.conclusionId],
      reason
    });
  };
  for (const subject of [...bySubject.keys()].sort()) {
    const group = bySubject.get(subject);
    const pass = group.filter(c => String(c.verdict || '').toUpperCase() === 'PASS');
    const fail = group.filter(c => String(c.verdict || '').toUpperCase() === 'FAIL');
    if (pass.length && fail.length) {
      push(CONFLICT_TYPES.CONCLUSION_CONTRADICTION, 'C1.same_subject_opposite_verdict', 'verdict', pass[0], fail[0],
        `同一目标 ${subject}：一条判 PASS、一条判 FAIL`);
    }
    const metricKeys = new Set();
    for (const c of group) for (const key of Object.keys(c.metrics || {})) metricKeys.add(key);
    for (const key of [...metricKeys].sort()) {
      const seen = [];
      for (const c of group) {
        if (!(key in (c.metrics || {}))) continue;
        const num = normNumber(c.metrics[key]);
        if (num == null) continue;
        if (!seen.some(s => s.num === num)) seen.push({ c, num });
      }
      if (seen.length > 1) {
        push(CONFLICT_TYPES.DATA_CONFLICT, 'C2.metric_value_mismatch', `metrics.${key}`, seen[0].c, seen[1].c,
          `同一目标 ${subject} 的 ${key}：${seen[0].num} ≠ ${seen[1].num}`);
      }
    }
    const phenomena = new Map();
    for (const c of group) {
      const f = c.failure || null;
      if (!f || !f.phenomenon) continue;
      if (!phenomena.has(f.phenomenon)) phenomena.set(f.phenomenon, []);
      phenomena.get(f.phenomenon).push(c);
    }
    for (const [phenomenon, list] of [...phenomena.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
      const distinct = [];
      for (const c of list) {
        const cause = String((c.failure && c.failure.cause) || '');
        if (cause && !distinct.some(d => d.cause === cause)) distinct.push({ c, cause });
      }
      if (distinct.length > 1) {
        push(CONFLICT_TYPES.ATTRIBUTION_DIVERGENCE, 'C3.same_phenomenon_different_cause', 'failure.cause', distinct[0].c, distinct[1].c,
          `同一现象「${phenomenon}」：归因为 ${distinct[0].cause} 与 ${distinct[1].cause}`);
      }
    }
  }
  return {
    conflicts,
    count: conflicts.length,
    by_type: {
      conclusion_contradiction: conflicts.filter(c => c.type === CONFLICT_TYPES.CONCLUSION_CONTRADICTION).length,
      data_conflict: conflicts.filter(c => c.type === CONFLICT_TYPES.DATA_CONFLICT).length,
      attribution_divergence: conflicts.filter(c => c.type === CONFLICT_TYPES.ATTRIBUTION_DIVERGENCE).length
    }
  };
}

/** 回放链：结论 → 评审（评审者 seat/run）→ run → 事件 seq。缺层即 chain_complete=false。 */
export function replayConclusion({ conclusionId, conclusions, reviews, runs }) {
  const conclusion = (conclusions || []).find(c => c.conclusionId === conclusionId);
  if (!conclusion) throw new Error(`结论不存在: ${conclusionId}`);
  const rs = (reviews || [])
    .filter(r => r.subjectConclusionId === conclusionId)
    .sort((a, b) => String(a.reviewId).localeCompare(String(b.reviewId)));
  const run = (runs || []).find(r => r.runId === conclusion.runId) || null;
  const events = run ? (run.events || []).slice().sort((a, b) => Number(a.seq) - Number(b.seq)) : [];
  const reviewsOk = rs.length > 0 && rs.every(r => r.reviewId && r.reviewerSeat && r.reviewerRunId);
  const runOk = Boolean(run && run.runId && Array.isArray(run.events));
  const eventsOk = events.length > 0 && events.every(e => Number.isInteger(Number(e.seq)) && e.type);
  const chain = {
    conclusion_id: conclusionId,
    conclusion: { subject: conclusion.subject ?? null, verdict: conclusion.verdict ?? null, run_id: conclusion.runId },
    reviews: rs.map(r => ({
      review_id: r.reviewId,
      reviewer_seat: r.reviewerSeat,
      reviewer_run_id: r.reviewerRunId,
      verdict: r.verdict ?? null
    })),
    run: run ? {
      run_id: run.runId,
      state: run.state ?? null,
      events: events.map(e => ({ seq: e.seq, type: e.type, at: e.at ?? null, payload: e.payload ?? null }))
    } : null,
    layers: [
      { layer: 1, kind: 'conclusion', id: conclusionId },
      { layer: 2, kind: 'reviews', ids: rs.map(r => r.reviewId) },
      { layer: 3, kind: 'run', id: run ? run.runId : null },
      { layer: 4, kind: 'events', seqs: events.map(e => e.seq) }
    ]
  };
  chain.chain_complete = Boolean(conclusion && reviewsOk && runOk && eventsOk && chain.layers.length >= 4);
  chain.replay_sha16 = sha16(JSON.stringify({
    conclusion_id: chain.conclusion_id,
    reviews: chain.reviews.map(r => [r.review_id, r.reviewer_seat, r.reviewer_run_id]).sort(),
    run: chain.run ? chain.run.run_id : null,
    events: chain.run ? chain.run.events.map(e => [e.seq, e.type]).sort((a, b) => a[0] - b[0]) : []
  }));
  return chain;
}
