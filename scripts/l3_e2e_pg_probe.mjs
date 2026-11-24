// OWNER: FACTORY
// L3 验收探针：PG 后端（ROUTER_BACKEND=pg + ROUTER_PG_URL 进程 env）跑 2 单 echo，
// 校验 tickets/events 落库、settings PG 读写、run.json meta=pg。只写自建库 smefactory。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = 'D:/HermesData/agent-router-fork';
const OUT = 'D:/HermesData/cache/lv3_work/l3_run';
const DATA = path.join(OUT, 'data');
const REPO = path.join(os.tmpdir(), 'l3-pg-repo');
const URL = process.env.ROUTER_PG_URL;
if (!URL) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }

fs.rmSync(DATA, { recursive: true, force: true });
fs.rmSync(REPO, { recursive: true, force: true });
fs.mkdirSync(REPO, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

const child = spawn(process.execPath,
  [path.join(ROOT, 'router.mjs'), 'l3 go', '--chat', '--repo', REPO, '--agents', 'code,page', '--data', DATA],
  { env: { ...process.env, AGENT_ROUTER_TEST_AGENTS: path.join(ROOT, 'scripts', 'l3_fake_agents.mjs'), ROUTER_BACKEND: 'pg' }, windowsHide: true });

let out = '';
child.stdout.on('data', d => out += d);
child.stderr.on('data', d => out += d);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const thread = () => { try { return fs.readFileSync(path.join(DATA, 'threads', 'manager.jsonl'), 'utf8'); } catch { return ''; } };

let finalSeen = false;
for (let i = 0; i < 150; i++) { await sleep(500); if (/FINAL: l3 two done/.test(thread())) { finalSeen = true; break; } }
await sleep(1200);

// 库侧核验（只读查询自建库）
const pg = await import('pg');
const Client = pg.default?.Client || pg.Client;
const db = new Client({ connectionString: URL });
await db.connect();
const tickets = (await db.query('select task_id, status, claim_state, assignee from router_tickets order by id')).rows;
const events = (await db.query('select count(*)::int n from router_task_events')).rows[0].n;
const evByType = (await db.query('select event_type, count(*)::int n from router_task_events group by 1 order by 1')).rows;
const doneEvents = evByType.find(r => r.event_type === 'task:done')?.n || 0;

// settings PG 读写（真实写自建库 router_settings）
const { SettingsStore } = await import(pathToFileURL(path.join(ROOT, 'core', 'settings-store.mjs')).href);
const store = new SettingsStore({ client: db, seats: ['code', 'page'] });
const before = await store.read();
const wrote = await store.write({ seats: { code: 'local-code' } }, { by: 'l3-probe' });
const after = await store.read();
const row = (await db.query("select key, value, updated_by from router_settings where key='seats'")).rows[0] || null;
await db.end();

const runMetas = [];
const runsDir = path.join(DATA, 'runs');
if (fs.existsSync(runsDir)) for (const d of fs.readdirSync(runsDir)) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(runsDir, d, 'run.json'), 'utf8'));
    runMetas.push({ runId: d, state: m.state, intent: m.meta?.intent, settings_backend: m.meta?.settings_backend });
  } catch {}
}

const board = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'board.json'), 'utf8')); } catch { return { tasks: [] }; } })();
const summary = {
  at: new Date().toISOString(),
  final_seen: finalSeen,
  tasks: (board.tasks || []).map(t => ({ id: t.id, title: t.title, assignee: t.assignee, status: t.status, result: t.result })),
  db: { tickets, tickets_done: tickets.filter(t => t.status === 'done').length, tickets_rows: tickets.length, events, events_by_type: evByType, done_events: doneEvents },
  settings: {
    backend_before: before.backend, backend_write: wrote.backend, backend_after: after.backend,
    wrote_seats: wrote.seats, after_seats: after.seats, db_row: row ? { key: row.key, value: row.value, updated_by: row.updated_by } : null
  },
  runs: runMetas
};
summary.ok = finalSeen && summary.tasks.length === 2 && summary.tasks.every(t => t.status === 'done')
  && summary.db.tickets_rows === 2 && summary.db.done_events >= 2 && summary.settings.backend_after === 'pg'
  && summary.settings.after_seats?.code === 'local-code' && summary.runs.every(r => r.settings_backend === 'pg');

fs.writeFileSync(path.join(OUT, 'l3_pg_evidence.json'), JSON.stringify(summary, null, 1));
fs.writeFileSync(path.join(OUT, 'router_pg.stdout.log'), out, 'utf8');
try { child.kill(); } catch {}
await sleep(1500);
try { if (!child.killed) child.kill('SIGKILL'); } catch {}
console.log(JSON.stringify({ ok: summary.ok, final_seen: summary.final_seen, tickets: tickets.map(t => `${t.task_id}:${t.status}`), events, settings_backend: summary.settings.backend_after, runs: summary.runs.map(r => `${r.runId}:${r.state}:${r.settings_backend}`) }, null, 1));
process.exit(summary.ok ? 0 : 1);
