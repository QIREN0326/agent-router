#!/usr/bin/env node
// R5 终封取证：8 标尺逐项 + 新 exe sha16 + 3931 活验（/health 200、面板可开）+ settings 读写
// + 多 run 隔离（3 并发）+ 人话报错 3 类 + 旧 exe 零改动。
// 只读探针：对 3931 只发 GET 与 /api/reload、/api/settings 这两个产品内置写端点（本机一次性实例，配置在临时 HOME）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RunStore } from '../core/run-store.mjs';
import { explainError } from '../core/humanize.mjs';
import { BudgetBook } from '../core/governance.mjs';

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const BASE = opt('base', 'http://127.0.0.1:3931');
const RUN_DIR = 'D:/HermesData/cache/lv3_work/r5_run';
fs.mkdirSync(RUN_DIR, { recursive: true });
const OUT = opt('out', path.join(RUN_DIR, 'r5_seal_evidence.json'));
const ROOT = 'D:/HermesData/agent-router-fork';

const sha16 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);
const size = f => fs.statSync(f).size;
const OLD_EXE = path.join(ROOT, 'dist/router.exe');
const NEW_EXE = path.join(ROOT, 'dist/router-r5.exe');
const oldBefore = { sha16: sha16(OLD_EXE), size: size(OLD_EXE) };

const get = async (p, headers = {}) => {
  const res = await fetch(BASE + p, { headers, redirect: 'manual' });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, location: res.headers.get('location'), text, json };
};
const post = async (p, body) => {
  const res = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
};

// ── 8 标尺（沿用 MAG-5 口径：逐项实测，不抄旧数字）─────────────────────────
const checks = {};

const health = await get('/health');
checks['health'] = { ok: health.status === 200 && health.json?.ok === true, status: health.status, body: health.json };

const rootJson = await get('/');
checks['status_json'] = {
  ok: rootJson.status === 200 && rootJson.json && ['tickets_open', 'events_24h', 'spans_24h', 'guards_triggered'].every(k => typeof rootJson.json[k] === 'number') && Array.isArray(rootJson.json.routing?.last_routes),
  status: rootJson.status, keys: rootJson.json ? Object.keys(rootJson.json) : []
};

const rootHtml = await get('/', { accept: 'text/html,application/xhtml+xml' });
checks['content_negotiation'] = { ok: rootHtml.status === 302 && rootHtml.location === '/router-ops', status: rootHtml.status, location: rootHtml.location };

const ops = await get('/router-ops');
checks['ops_panel'] = {
  ok: ops.status === 200 && /data-panel="ops-groups"/.test(ops.text) && /data-panel="ops-routes"/.test(ops.text) && /data-panel="ops-affinity"/.test(ops.text),
  status: ops.status, bytes: Buffer.byteLength(ops.text)
};

const groups = await get('/api/groups');
checks['provider_style_seats'] = {
  ok: groups.status === 200 && Array.isArray(groups.json?.seats) && groups.json.seats.length >= 5 && groups.json?.groups && Object.keys(groups.json.groups).length >= 3,
  status: groups.status, seats: groups.json?.seats || [], groups: groups.json ? Object.keys(groups.json.groups || {}) : []
};

const routeApi = await get('/api/route?intent=' + encodeURIComponent('修 bug 报错') + '&session=r5-probe');
checks['route_preview'] = {
  ok: routeApi.status === 200 && typeof routeApi.json?.group === 'string' && Array.isArray(routeApi.json?.order) && routeApi.json.order.length > 0 && typeof routeApi.json.affinity_hit === 'boolean',
  status: routeApi.status, group: routeApi.json?.group, order: routeApi.json?.order, affinity_hit: routeApi.json?.affinity_hit
};

const reload = await post('/api/reload');
checks['hot_reload'] = { ok: reload.status === 200 && reload.json?.reloaded === true, status: reload.status, body: reload.json };

const pages = {};
for (const p of ['/router-ops', '/router-delivery', '/router-portal', '/settings']) {
  const r = await get(p);
  pages[p] = { status: r.status, bytes: Buffer.byteLength(r.text) };
}
checks['four_pages'] = {
  ok: Object.entries(pages).every(([p, v]) => v.status === 200 && v.bytes > 500) && /成员档位/.test((await get('/settings')).text),
  pages
};

const postPage = await post('/router-ops');
const notFound = await get('/definitely-not-exists');
checks['readonly_boundary'] = { ok: postPage.status === 405 && notFound.status === 404, post_page_status: postPage.status, unknown_status: notFound.status };

// ── settings 读写（活 exe：一次性配置=临时 HOME，PG 为空串 → 内存后端，响应注明）──
const s1 = await get('/api/settings');
const write = await post('/api/settings', { seats: { kilo: 'local-code' } });
const s2 = await get('/api/settings');
const bad = await post('/api/settings', { seats: { ghost_seat: 'inherit' } });
checks['settings_rw'] = {
  ok: s1.status === 200 && s1.json?.ok === true && Array.isArray(s1.json.catalog) && s1.json.catalog.length >= 5
    && write.status === 200 && write.json?.ok === true
    && s2.json?.seats?.kilo === 'local-code'
    && bad.status === 400 && bad.json?.ok === false && Array.isArray(bad.json?.error?.fix) && bad.json.error.fix.length >= 2,
  backend: s1.json?.backend, save: write.json?.seats ? { kilo: write.json.seats.kilo, backend: write.json.backend } : null,
  readback: s2.json?.seats?.kilo, bad_error: bad.json?.error ? { code: bad.json.error.code, title: bad.json.error.title, fix: bad.json.error.fix.length } : null
};

// ── 多 run 隔离：3 并发 run（data/<run>/）────────────────────────────────
const runsRoot = path.join(RUN_DIR, 'data');
fs.rmSync(runsRoot, { recursive: true, force: true });
const store = new RunStore({ root: runsRoot });
const runIds = ['run-101', 'run-202', 'run-303'];
for (const id of runIds) store.create({ id, title: `r5 ${id}`, owner: 'worker' });
await Promise.all(runIds.map(async id => {
  for (let i = 0; i < 6; i++) {
    store.appendEvent(id, { type: 'step', actor: id, payload: { i } });
    store.update(id, { state: 'running', meta: { lastStep: i } }, { runId: id });
    await new Promise(r => setImmediate(r));
  }
  store.update(id, { state: 'done' }, { runId: id });
}));
let crossWriteRejected = false;
try { store.update('run-101', { state: 'failed' }, { runId: 'run-202' }); } catch { crossWriteRejected = true; }
const isolated = store.isolationReport();
checks['multi_run_isolation'] = {
  ok: isolated.length === 3 && isolated.every(r => r.state === 'done' && r.events === 6 && r.selfConsistent) && crossWriteRejected,
  runs: isolated, cross_write_rejected: crossWriteRejected, root: 'r5_run/data/<run>/'
};

// ── 人话报错 3 类（真实构造：缺失 key / 真预算拒绝 / 真连不上）───────────
const missingKey = explainError(Object.assign(new Error('missing R5_ABSENT_API_KEY'), { code: 'MISSING_KEY' }));
const bb = new BudgetBook({ mode: 'enforce' });
bb.open({ runId: 'r5-budget', limit: 2 });
bb.charge({ runId: 'r5-budget', units: 2 });
const denied = bb.charge({ runId: 'r5-budget', units: 2 });
const budgetErr = explainError(Object.assign(new Error(denied.reason), { code: 'BUDGET_EXCEEDED', runId: 'r5-budget' }), { hint: { spent: denied.spent, limit: denied.limit } });
let netErr;
try { await fetch('http://127.0.0.1:1/health', { signal: AbortSignal.timeout(2000) }); netErr = new Error('unexpected success'); }
catch (e) { netErr = e; }
const endpointErr = explainError(netErr, { url: 'http://127.0.0.1:1/health' });
const human = [missingKey, budgetErr, endpointErr];
const noStack = h => !/\n\s+at\s/.test(JSON.stringify(h));
checks['human_errors'] = {
  ok: human.every(h => h.human === true && h.title && h.cause && Array.isArray(h.fix) && h.fix.length >= 2 && noStack(h)),
  cases: human.map(h => ({ code: h.code, title: h.title, message: h.message, fix: h.fix.length, sample_fix: h.fix[0] }))
};

// ── exe 证据 ───────────────────────────────────────────────────────────────
const oldAfter = { sha16: sha16(OLD_EXE), size: size(OLD_EXE) };
const newExe = { sha16: sha16(NEW_EXE), size: size(NEW_EXE), path: 'dist/router-r5.exe' };
const live = checks.health.body?.pid ? { pid: checks.health.body.pid, backend: checks.health.body.backend } : null;
const liveOk = checks.health.ok;
// G5 口径：8 标尺（health 单列为活验项，不计入 8 项）
const yardsticks = ['status_json', 'content_negotiation', 'ops_panel', 'provider_style_seats', 'route_preview', 'hot_reload', 'four_pages', 'readonly_boundary'];
const yardOk = yardsticks.every(k => checks[k].ok);
const extraOk = checks.settings_rw.ok && checks.multi_run_isolation.ok && checks.human_errors.ok;
const oldUntouched = oldBefore.sha16 === oldAfter.sha16 && oldBefore.size === oldAfter.size && oldAfter.sha16 === '64676a990c8eb8a3';
const ok = yardOk && liveOk && extraOk && oldUntouched && /^[0-9a-f]{16}$/.test(newExe.sha16);

const evidence = {
  at: new Date().toISOString(),
  base: BASE,
  ok,
  exe: { old: { path: 'dist/router.exe', before: oldBefore, after: oldAfter, untouched: oldUntouched }, new: newExe, live, note: '旧 exe 留档不动；新 exe 另名 dist/router-r5.exe' },
  liveCheck: { ok: liveOk, health: checks.health },
  yardsticks: { count: yardsticks.length, list: yardsticks, ok: yardOk, checks },
  extras: { settings: checks.settings_rw, multiRun: checks.multi_run_isolation, humanErrors: checks.human_errors },
  files: {
    fourPiece: ['bin/router-exe.mjs', 'bin/sea-config.json', 'web/router-status.mjs', 'web/router-pages.mjs'],
    newFiles: ['core/settings-store.mjs', 'core/run-store.mjs', 'core/humanize.mjs', 'core/test-r5.mjs', 'scripts/r5_seal_probe.mjs']
  }
};
fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({
  ok,
  old_exe: oldAfter.sha16,
  old_untouched: oldUntouched,
  new_exe: newExe.sha16,
  new_exe_size: newExe.size,
  live,
  live_ok: liveOk,
  yardstick_count: yardsticks.length,
  yardsticks: Object.fromEntries(yardsticks.map(k => [k, checks[k].ok])),
  settings_rw: checks.settings_rw.ok,
  multi_run_isolation: checks.multi_run_isolation.ok,
  human_errors: checks.human_errors.ok,
  out: OUT
}, null, 2));
process.exit(ok ? 0 : 1);
