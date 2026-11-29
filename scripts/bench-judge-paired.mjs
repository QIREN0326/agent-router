#!/usr/bin/env node
// judgeTask 单任务路径 A/B（判定「优化是否引入回归」的配对测量）。
// Alma original。
//
// 做法：旧实现逐字内联复刻（与优化前一致），与新实现**在同一批随机事实**上配对比较，
// 每个实现各在独立子进程里测 N 次取中位数，排除同进程 JIT/GC 互相污染。
// 用法：node scripts/bench-judge-paired.mjs [--repeats 9] [--n 1920]
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const READINESS = pathToFileURL(path.join(HERE, '..', 'core', 'readiness.mjs')).href;
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const REPEATS = Math.max(1, Number(opt('repeats', 9)) || 9);
const N = Math.max(1, Number(opt('n', 1920)) || 1920);

const OLD_IMPL = `
function withConcurrencyOld(task, world, verdict) {
  if (verdict.decision !== 'ready' && verdict.decision !== 'followup-ready') return verdict;
  const running = (world.activeByAgent || {})[task.assignee] ?? 0;
  const limit = Math.max(1, (world.limits || {})[task.assignee] ?? 1);
  if (running >= limit) return { ...verdict, decision: 'queued', reason: 'concurrency ' + running + ' ≥ ' + limit };
  return verdict;
}
function judgeTaskOld(task, world) {
  const active = world.activeTaskIds instanceof Set ? world.activeTaskIds : new Set(world.activeTaskIds || []);
  const byId = new Map((world.tasks || []).map(t => [t.id, t]));
  const roster = world.roster || [];
  if (active.has(task.id)) return { task_id: task.id, decision: 'skip', reason: 'already-active' };
  if (!roster.includes(task.assignee)) return { task_id: task.id, decision: 'skip', reason: 'assignee-not-on-roster' };
  const followup = task.followup && !task.followup.state && ['done', 'failed'].includes(task.status) ? task.followup : null;
  if (followup) return withConcurrencyOld(task, world, { task_id: task.id, decision: 'followup-ready', reason: 'pending-followup' });
  if (task.status !== 'pending') return { task_id: task.id, decision: 'skip', reason: 'status=' + task.status };
  const blockers = (task.blocked_by || []).map(id => byId.get(id) || null);
  const failed = blockers.find(b => !b || b.status === 'failed');
  if (failed) return { task_id: task.id, decision: 'dep-failed', reason: 'dependency failed or missing', failed_dep: failed?.id ?? (task.blocked_by || []).find(id => !byId.get(id)) };
  const ready = blockers.every(b => b && b.status === 'done' && !active.has(b.id));
  if (!ready) return { task_id: task.id, decision: 'blocked', reason: 'dependency not finished' };
  return withConcurrencyOld(task, world, { task_id: task.id, decision: 'ready', reason: 'deps satisfied' });
}
`;

const worker = (impl, repeats) => `
const { judgeTask } = await import(${JSON.stringify(READINESS)});
${impl === 'old' ? OLD_IMPL : ''}
const fn = ${impl === 'old' ? 'judgeTaskOld' : 'judgeTask'};
const roster = ['dev','qa','ops','rev']; const limits = { dev: 3, qa: 2, ops: 4, rev: 2 };
const tasks = [];
for (let i = 1; i <= ${N}; i++) tasks.push({ id: 'T'+i, title: 'r', spec: 's', assignee: roster[i%4], status: 'pending', blocked_by: (i>1 && i%3!==0)?['T'+(i-1)]:[] });
const world = { tasks, roster, limits, activeTaskIds: [], activeByAgent: {} };
const t = f => { const t0 = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t0) / 1e6; };
for (let i = 0; i < 3; i++) for (const tk of tasks) fn(tk, world);
const o = [];
for (let r = 0; r < ${repeats}; r++) o.push(t(() => { for (const tk of tasks) fn(tk, world); }));
o.sort((a,b) => a-b);
console.log(JSON.stringify({ median: o[Math.floor(o.length/2)], min: o[0], max: o[o.length-1] }));
`;

const runImpl = impl => {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', worker(impl, REPEATS)], { encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop());
};

const med = a => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
const olds = [], news = [];
for (let i = 0; i < REPEATS; i++) { olds.push(runImpl('old').median); news.push(runImpl('new').median); }
const om = med(olds), nm = med(news);
console.log(JSON.stringify({
  n: N, repeats: REPEATS,
  oldMedianMs: +om.toFixed(1), newMedianMs: +nm.toFixed(1),
  deltaPct: +(((nm - om) / om) * 100).toFixed(1),
  oldRuns: olds.map(v => +v.toFixed(1)), newRuns: news.map(v => +v.toFixed(1)),
  verdict: Math.abs(nm - om) / om < 0.10 ? 'no-regression（差异在 ±10% 噪声带内）' : 'SIGNIFICANT-DELTA'
}, null, 2));
