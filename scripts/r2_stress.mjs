// R2 · 10 worker 并发认领压测（真 PG，独立数据库隔离）+ 过期窃取重平衡 + 悬空审计
// 连接串只从进程 env（ROUTER_PG_URL）取；不写 .env、不回显口令。
// 每次运行新建独立库 r2stress_<tag>，跑完 DROP，避免与同机其他会话互相污染。
import fs from 'node:fs';
import { createPgClient } from '../core/board-pg.mjs';
import {
  claimTicket, completeClaim, rebalanceExpired, auditClaims, detectDoubleClaims, newRunId
} from '../core/concurrency.mjs';

const OUT_DIR = 'D:/HermesData/cache/lv3_work/r2_run';
const TASKS = Number(process.env.R2_TASKS || 40);
const WORKERS = Number(process.env.R2_WORKERS || 10);
const base = process.env.ROUTER_PG_URL;
if (!base) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }

const dbName = `r2stress_${Date.now().toString(36)}`;
const urlFor = name => { const u = new URL(base); u.pathname = `/${name}`; return u.toString(); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const events = [];
const log = line => { events.push(line); console.log(line); };

const admin = await createPgClient(base);
await admin.query(`CREATE DATABASE ${dbName}`);

let dbClosed = false;
const dbUrl = urlFor(dbName);
const pool = [];
const connect = async () => { const c = await createPgClient(dbUrl); pool.push(c); return c; };

try {
  const setup = await connect();
  await setup.query(fs.readFileSync('D:/HermesData/agent-router-fork/scripts/r1_schema.sql', 'utf8'));

  const t0 = Date.now();
  const runTag = newRunId('r2stress');

  // 0) 建 N 个任务
  for (let i = 1; i <= TASKS; i++) {
    await setup.query(
      `INSERT INTO router_tickets (idempotency_key, task_id, title, spec, assignee, status)
       VALUES ($1,$2,$3,$4,'kilo','pending')`,
      [`${runTag}:${i}`, `${runTag}-${i}`, `stress-${i}`, `stress task ${i}`]
    );
  }
  log(`任务入池：${TASKS}（run=${runTag}，db=${dbName}）`);

  // 1) 10 worker 独立连接并发抢单
  const claims = [];
  const workerReports = [];
  async function worker(n) {
    const owner = `w${n}-${runTag}`;
    const db = await connect();
    let got = 0;
    const mine = [];
    try {
      for (;;) {
        const t = await claimTicket(db, { owner, leaseSeconds: 30 });
        if (!t) {
          await sleep(3);
          const left = await db.query("SELECT count(*)::int n FROM router_tickets WHERE status='pending'");
          if (left.rows[0].n === 0) break;
          continue;
        }
        claims.push({ ticket: t.id, owner, at: Date.now() });
        mine.push(t.id);
        got++;
        await db.query(
          "INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,'r2:claim',$2,$3::jsonb)",
          [Number(t.id.slice(1)), 'r2:claim', JSON.stringify({ owner })]
        );
        await sleep(1 + (n % 4));
        const r = await completeClaim(db, { ticket: t.id, owner, result: `done by ${owner}`, outcome: 'COMPLETED' });
        if (!r.ok) throw new Error(`complete failed ${t.id}: ${r.reason}`);
        await db.query(
          "INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,'r2:complete',$2,$3::jsonb)",
          [Number(t.id.slice(1)), 'r2:complete', JSON.stringify({ owner })]
        );
      }
    } finally { await db.end(); }
    workerReports.push({ worker: n, owner, claimed: got, tickets: mine });
    return got;
  }
  await Promise.all(Array.from({ length: WORKERS }, (_, i) => worker(i + 1)));
  log(`并发认领完成：${claims.length} 次 claim / ${WORKERS} workers / ${Date.now() - t0}ms`);

  const doubles = detectDoubleClaims(claims);
  const audit = await auditClaims(setup);
  const claimRows = await setup.query(
    'SELECT id, status, claim_state, checkout_run_id, execution_run_id, lease_owner, version, finished_at FROM router_tickets ORDER BY id'
  );

  // 2) 窃取重平衡：stale 连领 2 单（1s 租约）→ 全过期 → rebalance → fresh 重领 2 单
  const stealTag = newRunId('r2steal');
  for (let i = 1; i <= 2; i++) {
    await setup.query(
      `INSERT INTO router_tickets (idempotency_key, task_id, title, spec, assignee, status)
       VALUES ($1,$2,$3,$4,'kilo','pending')`,
      [`${stealTag}:${i}`, `${stealTag}-${i}`, `steal-${i}`, 'steal scenario']
    );
  }
  const staleOwner = `stale-${stealTag}`;
  const freshOwner = `fresh-${stealTag}`;
  const staleDb = await connect();
  const freshDb = await connect();
  const s1 = await claimTicket(staleDb, { owner: staleOwner, leaseSeconds: 1 });
  const s2 = await claimTicket(staleDb, { owner: staleOwner, leaseSeconds: 1 });
  await sleep(1600);
  const rebalanced = await rebalanceExpired(setup, { owner: 'rebalancer', limit: 10 });
  const f1 = await claimTicket(freshDb, { owner: freshOwner, leaseSeconds: 30 });
  const f2 = await claimTicket(freshDb, { owner: freshOwner, leaseSeconds: 30 });
  const staleWrite = s1 ? await completeClaim(staleDb, { ticket: s1.id, owner: staleOwner, result: 'late write' }) : { ok: false, reason: 'no-claim' };
  const freshWrite = f1 ? await completeClaim(freshDb, { ticket: f1.id, owner: freshOwner, result: 'after steal' }) : { ok: false, reason: 'no-claim' };
  const freshWrite2 = f2 ? await completeClaim(freshDb, { ticket: f2.id, owner: freshOwner, result: 'after steal 2' }) : { ok: false, reason: 'no-claim' };
  await staleDb.end(); await freshDb.end();

  const audit2 = await auditClaims(setup);
  const events2 = await setup.query("SELECT event_type, count(*)::int n FROM router_task_events GROUP BY event_type ORDER BY event_type");

  const expectedTerminal = TASKS + 2;
  const result = {
    ok: doubles.length === 0
      && claims.length === TASKS
      && new Set(claims.map(c => c.ticket)).size === TASKS
      && audit2.dangling === 0
      && audit2.activeClaims === 0
      && audit2.terminal === expectedTerminal
      && staleWrite.ok === false && staleWrite.reason === 'fenced'
      && freshWrite.ok === true && freshWrite2.ok === true
      && rebalanced.length === 2,
    at: new Date().toISOString(),
    db: dbName, runTag, tasks: TASKS, workers: WORKERS, durationMs: Date.now() - t0,
    claims: claims.length, uniqueTickets: new Set(claims.map(c => c.ticket)).size,
    doubleClaims: doubles,
    halfRelease: { dangling: audit2.dangling, activeClaims: audit2.activeClaims, terminal: audit2.terminal, expected: expectedTerminal },
    auditAfterWorkers: audit,
    workerReports,
    steal: {
      staleOwner, freshOwner,
      staleClaims: [s1 && s1.id, s2 && s2.id],
      rebalanced: rebalanced.map(r => r.id),
      freshClaims: [f1 && f1.id, f2 && f2.id],
      staleWrite, freshWrite: freshWrite.ok, freshWrite2: freshWrite2.ok
    },
    eventCounts: Object.fromEntries(events2.rows.map(r => [r.event_type, r.n])),
    claimRows: claimRows.rows
  };
  fs.writeFileSync(`${OUT_DIR}/stress.json`, JSON.stringify(result, null, 2));
  fs.writeFileSync(`${OUT_DIR}/stress_log.txt`, events.join('\n') + '\n', 'utf8');
  console.log(JSON.stringify({ ok: result.ok, claims: result.claims, unique: result.uniqueTickets, doubles: doubles.length, dangling: result.halfRelease.dangling, active: result.halfRelease.activeClaims, terminal: result.halfRelease.terminal, rebalanced: result.steal.rebalanced, fenced: result.steal.staleWrite.reason }));
  process.exitCode = result.ok ? 0 : 1;
} finally {
  for (const c of pool) { try { await c.end(); } catch {} }
  dbClosed = true;
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  } catch (e) { console.error('drop db failed:', e.message); }
  await admin.end();
}
