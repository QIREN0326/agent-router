#!/usr/bin/env node
// OWNER: FACTORY
// R2 · 三指标采集（直查库版，可复跑）：回流成功率 / 延迟 p50-p95 / 路由分布。
// 数据源 = 一次性 PG 的 router_task_events（claim:acquired ⇄ claim:finalized），不经过任何 API 面。
// 用法：ROUTER_PG_URL=postgres://... node scripts/r2_metrics.mjs [--out <json>]
import fs from 'node:fs';
import path from 'node:path';
import pgPkg from 'pg';

const { Client } = pgPkg;
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PGURL = process.env.ROUTER_PG_URL;
if (!PGURL) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const OUT = opt('out', null);

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null);

const db = new Client({ connectionString: PGURL });
await db.connect();
const acquired = (await db.query(
  `SELECT ticket_id, actor, COALESCE(payload->>'route','unknown') AS route, created_at
     FROM router_task_events WHERE event_type='claim:acquired' ORDER BY seq`)).rows;
const finalized = (await db.query(
  `SELECT ticket_id, actor, COALESCE(payload->>'status','unknown') AS status, created_at
     FROM router_task_events WHERE event_type='claim:finalized' ORDER BY seq`)).rows;
const states = (await db.query(
  `SELECT claim_state, status, count(*)::int AS n FROM router_tickets GROUP BY 1,2 ORDER BY 1,2`)).rows;

const firstAcquire = new Map();
for (const e of acquired) {
  const k = String(e.ticket_id);
  if (!firstAcquire.has(k)) firstAcquire.set(k, e);
}
const firstFinalize = new Map();
for (const e of finalized) {
  const k = String(e.ticket_id);
  if (!firstFinalize.has(k)) firstFinalize.set(k, e);
}

const latencies = [];
const mismatch = [];
for (const [ticket, a] of firstAcquire) {
  const f = firstFinalize.get(ticket);
  if (!f) continue;
  const ms = new Date(f.created_at) - new Date(a.created_at);
  if (Number.isFinite(ms) && ms >= 0) latencies.push(ms);
  if (f.actor !== a.actor) mismatch.push({ ticket, acquiredBy: a.actor, finalizedBy: f.actor });
}
const unmatchedAcquired = [...firstAcquire.keys()].filter(t => !firstFinalize.has(t));
const unmatchedFinalized = [...firstFinalize.keys()].filter(t => !firstAcquire.has(t));

const sorted = [...latencies].sort((x, y) => x - y);
const routeDistribution = {};
for (const e of acquired) routeDistribution[e.route] = (routeDistribution[e.route] || 0) + 1;

const result = {
  at: new Date().toISOString(),
  source: 'router_task_events（直查库）',
  successRate: {
    finalized: firstFinalize.size,
    acquired: firstAcquire.size,
    ratio: firstAcquire.size ? Number((firstFinalize.size / firstAcquire.size).toFixed(4)) : 0
  },
  latency: {
    unit: 'ms', samples: latencies.length,
    min: sorted[0] ?? null, avg: sorted.length ? Math.round(latencies.reduce((n, v) => n + v, 0) / sorted.length) : null,
    p50: pct(sorted, 0.5), p95: pct(sorted, 0.95), max: sorted.at(-1) ?? null
  },
  routeDistribution,
  events: { acquired: acquired.length, finalized: finalized.length },
  tickets: states,
  integrity: { unmatchedAcquired, unmatchedFinalized, actorMismatch: mismatch }
};
result.ok = result.successRate.ratio === 1
  && unmatchedAcquired.length === 0 && unmatchedFinalized.length === 0 && mismatch.length === 0
  && acquired.length > 0;

if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ok: result.ok, ...result.successRate, latency: result.latency, routeDistribution }, null, 2));
await db.end().catch(() => {});
process.exit(result.ok ? 0 : 1);
