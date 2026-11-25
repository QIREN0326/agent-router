#!/usr/bin/env node
// R2 · 10 并发认领压测（真 PG，一次性隔离库 5433）
// 断言：① 零双领（每个任务在 claim:acquired 里只出现 1 个 run）
//       ② 零半释放（无悬空 CLAIMED；每条认领都有 claim:finalized 终态事件）
// 用法：ROUTER_PG_URL=postgres://... node scripts/r2_concurrency_stress.mjs [--tasks 20] [--workers 10] [--out <json>]
import fs from 'node:fs';
import path from 'node:path';
import { BoardPg, createPgClient } from '../core/board-pg.mjs';
import { ClaimCoordinator, PgClaimAdapter, WakeQueue, auditClaims } from '../core/concurrency.mjs';

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PGURL = process.env.ROUTER_PG_URL;
if (!PGURL) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const TASKS = Math.max(1, Number(opt('tasks', 20)));
const WORKERS = Math.max(1, Number(opt('workers', 10)));
const OUT = opt('out', null);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sql = fs.readFileSync(new URL('./r1_schema.sql', import.meta.url), 'utf8');

const SEATS = ['kilo', 'opencode', 'omp', 'cline', 'pi'];
const ROUTES = ['local-code', 'local-page', 'local-quick', 'local-review', 'local-default'];

const admin = new PgClaimAdapter({ connectionString: PGURL });
const board = new BoardPg({ connectionString: PGURL });
const client = await createPgClient(PGURL);
await client.query(sql);
// 旧库兼容：execution_run_id 为 S0 并表新增列，缺失时补（幂等）
await client.query('ALTER TABLE router_tickets ADD COLUMN IF NOT EXISTS execution_run_id TEXT');
await client.query('TRUNCATE router_task_events, router_messages, router_tickets RESTART IDENTITY CASCADE');
const emptyAtStart = (await client.query('select count(*)::int n from router_tickets')).rows[0].n === 0;

// 1) 建任务（任务板事件同时喂 wake 队列，验证合并）
const wake = new WakeQueue();
const observer = new ClaimCoordinator({ adapter: new PgClaimAdapter({ connectionString: PGURL }), runId: 'observer', wake });
observer.attachBoard(board);
for (let i = 0; i < TASKS; i++) {
  await board.createTask({ title: `r2 task ${i + 1}`, assignee: SEATS[i % SEATS.length], idempotency_key: `r2:stress:${i + 1}` }, 'r2-stress');
}
const createdWakes = wake.size;

// 2) 10 个 worker 各持独立 PG 连接并发认领（真争抢）
const claims = [];
const claimedBy = new Map(); // taskId -> Set(runId)
const perWorker = [];

async function worker(i) {
  const adapter = new PgClaimAdapter({ connectionString: PGURL });
  const coord = new ClaimCoordinator({ adapter, runId: `w${i}`, leaseSeconds: 120, wake });
  const route = ROUTES[i % ROUTES.length];
  let got = 0;
  for (;;) {
    const task = await coord.claimNext({ route });
    if (!task) break;
    const t0 = Date.now();
    if (!claimedBy.has(task.id)) claimedBy.set(task.id, new Set());
    claimedBy.get(task.id).add(`w${i}`);
    await sleep(2 + ((i * 7 + got * 3) % 12)); // 模拟执行抖动
    const fin = await coord.finalize(task.id, { status: 'done', result: `w${i}:done:${task.id}` });
    claims.push({
      taskId: task.id, runId: `w${i}`, route,
      acquiredAt: new Date(t0).toISOString(), finalizedAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0, terminal: fin.claim_state, status: fin.status,
      locksAtClaim: { checkout_run_id: task.checkout_run_id, execution_run_id: task.execution_run_id }
    });
    got++;
  }
  perWorker.push({ runId: `w${i}`, route, claimed: got });
}

const startedAt = new Date();
await Promise.all(Array.from({ length: WORKERS }, (_, i) => worker(i)));
const finishedAt = new Date();

// 3.5) 单任务热区对撞：10 个 run 同时定向抢同一个任务，只能有 1 个赢家
const raceTask = await board.createTask({ title: 'r2 single-task race', assignee: 'kilo', idempotency_key: 'r2:race:1' }, 'r2-stress');
const racers = Array.from({ length: WORKERS }, (_, i) => new ClaimCoordinator({
  adapter: new PgClaimAdapter({ connectionString: PGURL }), runId: `race${i}`
}));
const raceResults = await Promise.all(racers.map(c => c.claim(raceTask.id, { route: 'local-default' })));
const winnerIdx = raceResults.findIndex(Boolean);
const winner = winnerIdx >= 0 ? raceResults[winnerIdx] : null;
if (winner) await racers[winnerIdx].finalize(raceTask.id, { status: 'done', result: 'race:done' });
const singleTaskRace = {
  simultaneous: racers.length,
  winners: raceResults.filter(Boolean).length,
  winnerRun: winner ? `race${winnerIdx}` : null,
  doubleLockAtClaim: winner ? (winner.checkout_run_id === `race${winnerIdx}` && winner.execution_run_id === `race${winnerIdx}`) : false
};

// 3.6) 外来写者检查：本次库只应有 TASKS+1 行（本 run 自建），任何多余行 = 有人并发写 5433（证据作废）
const totalRows = (await client.query('select count(*)::int n from router_tickets')).rows[0].n;
const expectedRows = TASKS + 1;
const foreignRows = (await client.query('select id, task_id from router_tickets where id > $1 order by id', [expectedRows])).rows;
const claimsInRange = claims.every(c => {
  const n = Number(String(c.taskId).replace(/^T/, ''));
  return Number.isInteger(n) && n >= 1 && n <= TASKS;
});
const isolation = { emptyAtStart, expectedRows, totalRows, foreignRows: foreignRows.map(r => ({ id: r.id, task_id: r.task_id })), claimsInRange };

// 3) 库内复核
const rows = await admin.listClaims();
const ev = await client.query(
  `SELECT seq, ticket_id, event_type, actor, payload, created_at
     FROM router_task_events WHERE event_type IN ('claim:acquired','claim:finalized') ORDER BY seq`);
const acquires = ev.rows.filter(r => r.event_type === 'claim:acquired');
const finalizes = ev.rows.filter(r => r.event_type === 'claim:finalized');

const byTicket = new Map();
for (const e of acquires) {
  const k = String(e.ticket_id);
  if (!byTicket.has(k)) byTicket.set(k, new Set());
  byTicket.get(k).add(e.actor);
}
const doubleClaim = [...byTicket.entries()].filter(([, runs]) => runs.size > 1).map(([ticket, runs]) => ({ ticket, runs: [...runs] }));
const acquiredTickets = new Set(acquires.map(e => String(e.ticket_id)));
const finalizedTickets = new Set(finalizes.map(e => String(e.ticket_id)));
const missingTerminal = [...acquiredTickets].filter(t => !finalizedTickets.has(t));
const orphanFinalize = [...finalizedTickets].filter(t => !acquiredTickets.has(t));
const audit = auditClaims(rows);
const wakeBatch = observer.takeWakes();

const summary = {
  ok: doubleClaim.length === 0 && missingTerminal.length === 0 && orphanFinalize.length === 0 && audit.ok
    && singleTaskRace.winners === 1 && singleTaskRace.doubleLockAtClaim
    && isolation.emptyAtStart && isolation.totalRows === isolation.expectedRows && isolation.claimsInRange,
  tasks: TASKS, workers: WORKERS,
  claimsTotal: claims.length,
  claimsPerWorker: perWorker,
  distinctClaimedTasks: claimedBy.size,
  zeroDoubleClaim: doubleClaim.length === 0,
  zeroHalfRelease: missingTerminal.length === 0 && audit.danglingClaimed.length === 0,
  doubleClaim, missingTerminal, orphanFinalize,
  audit,
  singleTaskRace,
  isolation,
  wake: { pushed: wake.stats.pushed, merged: wake.stats.merged, drainedToBatch: wakeBatch.length, pendingAfterDrain: wake.size, createdWakes, stats: wake.stats },
  latencyMs: {
    min: Math.min(...claims.map(c => c.elapsedMs)),
    max: Math.max(...claims.map(c => c.elapsedMs)),
    avg: Math.round(claims.reduce((n, c) => n + c.elapsedMs, 0) / (claims.length || 1))
  },
  startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString()
};

// 4) 库内 claim 行证据（每任务一行：双锁/终态）
const claimRows = rows.map(r => ({
  taskId: r.id, status: r.status, claim_state: r.claim_state,
  checkout_run_id: r.checkout_run_id, execution_run_id: r.execution_run_id, result: r.result
}));

const evidence = { summary, claims, claimRows, eventCount: ev.rows.length };
const outPath = OUT || path.join(process.cwd(), 'r2_concurrency_stress.json');
fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ...summary, outPath }, null, 2));
await client.end().catch(() => {});
process.exit(summary.ok ? 0 : 1);
