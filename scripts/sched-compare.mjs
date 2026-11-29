#!/usr/bin/env node
// 调度决策对拍（M3 · G8）：旧 Scheduler kick() trace vs 新 readiness simulateKick()。
// Alma original。
//
// 用法：
//   node scripts/sched-compare.mjs --fixtures <fixtures.json> [--whitelist docs/whitelists/sched-compare.json] [--json]
// fixtures.json：[{ name, tasks, roster, limits, activeTaskIds?, activeByAgent? }]（task 形如 Board 任务）
//
// 判据：started/queued/blocked 三序逐条一致，或差异全部命中白名单（双签条目）→ exit 0。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Board } from '../core/board.mjs';
import { Scheduler } from '../core/scheduler.mjs';
import { simulateKick } from '../core/readiness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

/** 内置基准 fixtures（与 core/test-readiness.mjs 对拍矩阵同构，供 CI/手工复跑）。 */
export const DEFAULT_FIXTURES = Object.freeze([
  {
    name: 'basic-matrix',
    tasks: [
      { id: 'T1', title: 'a', assignee: 'dev', status: 'pending', blocked_by: [] },
      { id: 'T2', title: 'b', assignee: 'dev', status: 'pending', blocked_by: ['T1'] },
      { id: 'T3', title: 'c', assignee: 'qa', status: 'failed', blocked_by: [] },
      { id: 'T4', title: 'd', assignee: 'ghost', status: 'pending', blocked_by: [] },
      { id: 'T5', title: 'e', assignee: 'qa', status: 'pending', blocked_by: ['T3'] }
    ],
    roster: ['dev', 'qa'], limits: { dev: 5, qa: 5 }
  },
  {
    name: 'concurrency-cap',
    tasks: [
      { id: 'T1', title: 'a', assignee: 'dev', status: 'pending', blocked_by: [] },
      { id: 'T2', title: 'b', assignee: 'dev', status: 'pending', blocked_by: [] }
    ],
    roster: ['dev'], limits: { dev: 1 }
  },
  {
    name: 'followup-bypasses-deps',
    tasks: [
      { id: 'T1', title: 'a', assignee: 'dev', status: 'done', blocked_by: [], followup: { message: 'more', state: null, previousResult: 'old' } }
    ],
    roster: ['dev'], limits: { dev: 5 }
  }
]);

/** 对拍一个 fixture：返回 { name, old, next, diff }。 */
export function compareFixture(fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-compare-'));
  const board = new Board(path.join(dir, 'board.json'));
  for (const t of fixture.tasks) {
    if (t.status !== 'pending') {
      board.createTask({ title: t.title, spec: t.spec || '', assignee: t.assignee, blocked_by: t.blocked_by || [] }, 'manager');
      const patch = { status: t.status };
      if (t.followup) patch.followup = t.followup;
      board.updateTask(t.id, patch, 'manager');
    } else {
      board.createTask({ title: t.title, spec: t.spec || '', assignee: t.assignee, blocked_by: t.blocked_by || [] }, 'manager');
      if (t.followup) board.updateTask(t.id, { followup: t.followup }, 'manager');
    }
  }
  const snapshot = structuredClone(board.tasks);
  const trace = { started: [], queued: [], blocked: [] };
  const scheduler = new Scheduler({ board, agents: fixture.roster, concurrency: fixture.limits || {}, run: () => new Promise(() => {}) });
  scheduler.on('started', t => trace.started.push(t.id));
  scheduler.on('queued', t => trace.queued.push(t.id));
  scheduler.on('blocked', t => trace.blocked.push(t.id));
  scheduler.kick();
  const next = simulateKick({
    tasks: snapshot, roster: fixture.roster, limits: fixture.limits || {},
    activeTaskIds: fixture.activeTaskIds || [], activeByAgent: fixture.activeByAgent || {}
  });
  fs.rmSync(dir, { recursive: true, force: true });
  const diff = [];
  for (const key of ['started', 'queued', 'blocked']) {
    if (JSON.stringify(trace[key]) !== JSON.stringify(next[key])) diff.push({ kind: key, old: trace[key], next: next[key] });
  }
  return { name: fixture.name, old: trace, next, diff };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const fixturesPath = opt('--fixtures', null);
  const fixtures = fixturesPath ? JSON.parse(fs.readFileSync(fixturesPath, 'utf8')) : DEFAULT_FIXTURES;
  const whitelistPath = opt('--whitelist', path.join(HERE, '..', 'docs', 'whitelists', 'sched-compare.json'));
  let whitelist = [];
  try { whitelist = JSON.parse(fs.readFileSync(whitelistPath, 'utf8')) || []; } catch { whitelist = []; }
  const results = fixtures.map(compareFixture);
  const problems = [];
  for (const r of results) {
    for (const d of r.diff) {
      const wl = whitelist.find(w => w.fixture === r.name && w.kind === d.kind && w.reason && w.signed);
      if (!wl) problems.push({ fixture: r.name, ...d });
    }
  }
  const ok = problems.length === 0;
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ ok, results, problems, whitelist: whitelist.length }, null, 2));
  } else {
    console.log(`${ok ? '✔' : '✖'} 调度决策对拍 · fixtures=${results.length} · 差异=${problems.length} · 白名单=${whitelist.length}`);
    for (const p of problems) console.log(`  - [${p.fixture}/${p.kind}] old=${JSON.stringify(p.old)} next=${JSON.stringify(p.next)}`);
  }
  process.exit(ok ? 0 : 1);
}
