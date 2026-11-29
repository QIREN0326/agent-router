#!/usr/bin/env node
// readiness 判定差分测试：证明「预建索引」优化**不改变任何判定结果**。
// Alma original。
//
// 用法：node scripts/readiness-diff.mjs [--cases 20000]
// 做法：对同一批随机 board 事实，分别跑「旧实现（每任务重建 Map）」与「新实现（索引建一次）」，
// 逐条比对 judgeTask / evaluateReadiness / simulateKick 的输出（逐字段 JSON 全等）。
import { judgeTask, evaluateReadiness, simulateKick } from '../core/readiness.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const CASES = Math.max(1, Number(opt('cases', 20000)) || 20000);

// ── 旧实现（优化前逐字复刻，作为判定基准）──
function judgeTaskOld(task, world) {
  const active = world.activeTaskIds instanceof Set ? world.activeTaskIds : new Set(world.activeTaskIds || []);
  const byId = new Map((world.tasks || []).map(t => [t.id, t]));
  const roster = world.roster || [];
  if (active.has(task.id)) return { task_id: task.id, decision: 'skip', reason: 'already-active' };
  if (!roster.includes(task.assignee)) return { task_id: task.id, decision: 'skip', reason: 'assignee-not-on-roster' };
  const followup = task.followup && !task.followup.state && ['done', 'failed'].includes(task.status) ? task.followup : null;
  if (followup) return withConcurrencyOld(task, world, { task_id: task.id, decision: 'followup-ready', reason: 'pending-followup' });
  if (task.status !== 'pending') return { task_id: task.id, decision: 'skip', reason: `status=${task.status}` };
  const blockers = (task.blocked_by || []).map(id => byId.get(id) || null);
  const failed = blockers.find(b => !b || b.status === 'failed');
  if (failed) return { task_id: task.id, decision: 'dep-failed', reason: 'dependency failed or missing', failed_dep: failed?.id ?? (task.blocked_by || []).find(id => !byId.get(id)) };
  const ready = blockers.every(b => b && b.status === 'done' && !active.has(b.id));
  if (!ready) return { task_id: task.id, decision: 'blocked', reason: 'dependency not finished' };
  return withConcurrencyOld(task, world, { task_id: task.id, decision: 'ready', reason: 'deps satisfied' });
}
function withConcurrencyOld(task, world, verdict) {
  if (verdict.decision !== 'ready' && verdict.decision !== 'followup-ready') return verdict;
  const running = (world.activeByAgent || {})[task.assignee] ?? 0;
  const limit = Math.max(1, (world.limits || {})[task.assignee] ?? 1);
  if (running >= limit) return { ...verdict, decision: 'queued', reason: `concurrency ${running} ≥ ${limit}` };
  return verdict;
}
function evaluateReadinessOld(world) {
  return (world.tasks || []).map(t => judgeTaskOld(t, world));
}
function simulateKickOld(world) {
  const active = new Set(world.activeTaskIds instanceof Set ? [...world.activeTaskIds] : (world.activeTaskIds || []));
  const activeByAgent = { ...(world.activeByAgent || {}) };
  const started = [], queued = [], blocked = [];
  for (const task of world.tasks || []) {
    const v = judgeTaskOld(task, { ...world, activeTaskIds: active, activeByAgent });
    if (v.decision === 'ready' || v.decision === 'followup-ready') {
      started.push(task.id); active.add(task.id);
      activeByAgent[task.assignee] = (activeByAgent[task.assignee] || 0) + 1;
    } else if (v.decision === 'queued') queued.push(task.id);
    else if (v.decision === 'dep-failed') blocked.push(task.id);
  }
  return { started, queued, blocked };
}

// ── 随机事实生成（含边界：缺件依赖/失败依赖/续派/不在花名册/并发打满/已活跃）──
let seed = 20261129;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const pick = a => a[Math.floor(rnd() * a.length)];

function makeBoard(n) {
  const roster = ['dev', 'qa', 'ops', 'rev', 'ghost'];
  const limits = { dev: 1 + Math.floor(rnd() * 3), qa: 2, ops: 1, rev: 5 };
  const tasks = [];
  for (let i = 1; i <= n; i++) {
    const status = pick(['pending', 'pending', 'pending', 'in_progress', 'done', 'failed']);
    const deps = [];
    const nd = Math.floor(rnd() * 3);
    for (let d = 0; d < nd; d++) {
      const r = rnd();
      if (r < 0.12) deps.push(`T_MISSING_${i}_${d}`);     // 缺件依赖
      else if (r < 0.2) deps.push(`T${1 + Math.floor(rnd() * n)}`); // 可能自指/前向依赖
      else deps.push(`T${1 + Math.floor(rnd() * Math.max(1, i))}`);
    }
    const t = {
      id: `T${i}`, title: `t-${i}`, spec: 's', assignee: pick(roster),
      status, blocked_by: deps, result: status === 'done' ? 'ok' : null
    };
    if (rnd() < 0.08) t.followup = { message: 'more', state: null, previousResult: 'old' };
    else if (rnd() < 0.05) t.followup = { message: 'more', state: 'running', previousResult: 'old' };
    tasks.push(t);
  }
  const activeIds = [];
  for (let i = 0; i < n; i++) if (rnd() < 0.1) activeIds.push(`T${1 + Math.floor(rnd() * n)}`);
  const activeByAgent = {};
  for (const a of roster) activeByAgent[a] = Math.floor(rnd() * 4);
  return { tasks, roster, limits, activeTaskIds: activeIds, activeByAgent };
}

const problems = [];
let compared = 0;
for (let c = 0; c < CASES; c++) {
  const n = 1 + Math.floor(rnd() * 40);
  const world = makeBoard(n);

  // judgeTask 逐条比对
  for (const t of world.tasks) {
    const a = judgeTaskOld(t, world);
    const b = judgeTask(t, world);
    compared++;
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      problems.push({ case: c, kind: 'judgeTask', id: t.id, old: a, next: b });
      if (problems.length > 20) break;
    }
  }
  // evaluateReadiness 全板比对
  const ea = evaluateReadinessOld(world);
  const eb = evaluateReadiness(world);
  compared++;
  if (JSON.stringify(ea) !== JSON.stringify(eb)) problems.push({ case: c, kind: 'evaluateReadiness', old: ea, next: eb });
  // simulateKick 增量模拟比对
  const sa = simulateKickOld(world);
  const sb = simulateKick(world);
  compared++;
  if (JSON.stringify(sa) !== JSON.stringify(sb)) problems.push({ case: c, kind: 'simulateKick', old: sa, next: sb });
  if (problems.length > 20) break;
}

const ok = problems.length === 0;
console.log(JSON.stringify({ ok, cases: CASES, compared, diffs: problems.length, problems: problems.slice(0, 5) }, null, 2));
process.exit(ok ? 0 : 1);
