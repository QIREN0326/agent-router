// OWNER: FACTORY
// R5 单测：多 run 隔离 · 人话报错 · settings 读写（内存/PG 降级）· 面板服务集成（/health、/settings、只读边界）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore, RunIsolationError } from './run-store.mjs';
import { explainError, missingKeyError, budgetExceededError, endpointUnreachableError, HumanError } from './humanize.mjs';
import { SettingsStore, SETTING_CATALOG } from './settings-store.mjs';
import { createStatusServer } from '../web/router-status.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'r5-'));
const hasStack = text => /\n\s+at\s|Error:\s*\n\s+at\s/.test(String(text));

test('多 run 隔离：3 个并发 run 各自写自己的目录，状态不串', async () => {
  const store = new RunStore({ root: tmp() });
  const ids = ['run-alpha', 'run-beta', 'run-gamma'];
  for (const id of ids) store.create({ id, title: id, owner: 'worker' });
  await Promise.all(ids.map(async id => {
    for (let i = 0; i < 5; i++) {
      store.appendEvent(id, { type: 'step', actor: id, payload: { i } });
      store.update(id, { state: 'running', meta: { [id]: i } }, { runId: id });
      await new Promise(r => setImmediate(r));
    }
    store.update(id, { state: 'done' }, { runId: id });
  }));
  const report = store.isolationReport();
  assert.equal(report.length, 3);
  for (const r of report) {
    assert.equal(r.state, 'done');
    assert.equal(r.events, 5);
    assert.equal(r.selfConsistent, true);
  }
  for (const id of ids) {
    assert.equal(store.get(id).meta[id] !== undefined, true);
    assert.ok(store.events(id).every(e => e.runId === id && e.actor === id));
  }
  assert.deepEqual(store.list().map(r => r.runId).sort(), [...ids].sort());
});

test('多 run 隔离：跨 run 写入/非法 id/重复 id 一律拒绝', () => {
  const store = new RunStore({ root: tmp() });
  store.create({ id: 'run-a' });
  store.create({ id: 'run-b' });
  assert.throws(() => store.update('run-a', { state: 'done' }, { runId: 'run-b' }), RunIsolationError);
  assert.throws(() => store.update('run-a', { runId: 'run-b' }), RunIsolationError);
  assert.throws(() => store.get('../escape'), RunIsolationError);
  assert.throws(() => store.assertId('..'), RunIsolationError);
  assert.throws(() => store.assertId('a/b'), RunIsolationError);
  assert.throws(() => store.create({ id: 'run-a' }), RunIsolationError);
  assert.throws(() => store.appendEvent('nope', { type: 'x' }), RunIsolationError);
  assert.equal(store.get('run-a').state, 'running');
});

test('人话报错：缺 key / 预算超限 / 端点不通 三类都带原因与修复指引，且无 stack', () => {
  const cases = [
    explainError(Object.assign(new Error('missing key DEEPSEEK_API_KEY'), { code: 'MISSING_KEY' })),
    explainError(Object.assign(new Error('budget exhausted'), { code: 'BUDGET_EXCEEDED', runId: 'r-1' }), { hint: { spent: 5, limit: 5 } }),
    explainError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }), { url: 'http://127.0.0.1:1/health' })
  ];
  const codes = cases.map(c => c.code);
  assert.deepEqual(codes, ['MISSING_KEY', 'BUDGET_EXCEEDED', 'ENDPOINT_UNREACHABLE']);
  for (const c of cases) {
    assert.ok(c.title && c.message, c.code);
    assert.ok(Array.isArray(c.fix) && c.fix.length >= 2, `${c.code} 需要至少两条修复指引`);
    assert.equal(c.human, true);
    assert.equal(hasStack(JSON.stringify(c)), false);
  }
  assert.match(cases[0].fix.join(' '), /\.env/);
  assert.match(cases[1].message, /预算/);
  assert.match(cases[2].fix.join(' '), /curl/);
});

test('人话报错：已人话版的错误原样返回；未知错误也给指引而非裸 stack', () => {
  const pre = missingKeyError({ name: 'X_API_KEY' });
  assert.equal(explainError(pre), pre);
  assert.ok(budgetExceededError({ spent: 1, limit: 1 }).fix.length >= 2);
  assert.ok(endpointUnreachableError({ url: 'http://x' }).fix.length >= 2);
  const unknown = explainError(new Error('boom'));
  assert.equal(unknown.code, 'UNEXPECTED_ERROR');
  assert.ok(unknown.fix.length >= 2);
  assert.equal(hasStack(JSON.stringify(unknown)), false);
  const he = new HumanError(unknown);
  assert.equal(he.code, 'UNEXPECTED_ERROR');
});

test('settings：内存后端读写通 + 校验失败给人话（未知成员/非法档位/坏请求体）', async () => {
  const store = new SettingsStore({ seats: ['kilo', 'opencode'] });
  const before = await store.read();
  assert.equal(before.backend, 'memory');
  assert.deepEqual(before.seats, { kilo: 'inherit', opencode: 'inherit' });
  assert.deepEqual(before.catalog, SETTING_CATALOG);
  const w = await store.write({ seats: { kilo: 'local-code' } }, { by: 'test' });
  assert.equal(w.ok, true);
  assert.equal(w.backend, 'memory');
  const after = await store.read();
  assert.equal(after.seats.kilo, 'local-code');
  assert.equal(after.seats.opencode, 'inherit');
  assert.equal(after.updated_by, 'test');
  await assert.rejects(() => store.write({ seats: { nobody: 'inherit' } }), e => e.code === 'SETTINGS_UNKNOWN_SEAT' && e.human.fix.length >= 2);
  await assert.rejects(() => store.write({ seats: { kilo: 'gpt-nope' } }), e => e.code === 'SETTINGS_BAD_PROFILE');
  await assert.rejects(() => store.write({ nope: 1 }), e => e.code === 'SETTINGS_NO_SEATS');
  await assert.rejects(() => store.write([]), e => e.code === 'SETTINGS_BAD_BODY');
});

test('settings：PG 后端可读写；查询失败自动降级内存并注明', async () => {
  const rows = [];
  const pg = {
    query: async (sql, params = []) => {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/SELECT value, updated_at, updated_by/.test(sql)) return { rows: rows.slice(0, 1) };
      if (/INSERT INTO router_settings/.test(sql)) {
        rows[0] = { value: JSON.parse(params[0]), updated_at: new Date().toISOString(), updated_by: params[1] };
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  const store = new SettingsStore({ client: pg, seats: ['kilo'] });
  const w = await store.write({ seats: { kilo: 'dispatch' } }, { by: 'ops' });
  assert.equal(w.backend, 'pg');
  const r = await store.read();
  assert.equal(r.backend, 'pg');
  assert.equal(r.seats.kilo, 'dispatch');
  const broken = new SettingsStore({ client: { query: async () => { throw new Error('db down'); } }, seats: ['kilo'] });
  const rb = await broken.read();
  assert.equal(rb.backend, 'memory');
  assert.ok(rb.degraded_reason);
});

test('面板服务集成：/health、/settings 页、设置读写、人话 400、只读边界、内容协商', async t => {
  const dir = tmp();
  const providers = path.join(dir, 'providers.json');
  fs.copyFileSync(path.join(process.cwd(), 'core', 'agent-providers.json'), providers);
  const cfgPath = path.join(dir, 'router-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ port: 3931 }));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'affinity.json'), JSON.stringify({ sessions: {}, failed: {} }));
  const old = { p: process.env.ROUTER_AGENT_PROVIDERS, s: process.env.ROUTER_STATE_DIR, c: process.env.ROUTER_CONFIG_PATH };
  Object.assign(process.env, { ROUTER_AGENT_PROVIDERS: providers, ROUTER_STATE_DIR: stateDir, ROUTER_CONFIG_PATH: cfgPath });
  t.after(() => {
    if (old.p === undefined) delete process.env.ROUTER_AGENT_PROVIDERS; else process.env.ROUTER_AGENT_PROVIDERS = old.p;
    if (old.s === undefined) delete process.env.ROUTER_STATE_DIR; else process.env.ROUTER_STATE_DIR = old.s;
    if (old.c === undefined) delete process.env.ROUTER_CONFIG_PATH; else process.env.ROUTER_CONFIG_PATH = old.c;
  });

  const rows = [];
  const client = {
    query: async (sql, params = []) => {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/SELECT value, updated_at, updated_by/.test(sql)) return { rows: rows.slice(0, 1) };
      if (/INSERT INTO router_settings/.test(sql)) {
        rows[0] = { value: JSON.parse(params[0]), updated_at: new Date().toISOString(), updated_by: params[1] };
        return { rows: [] };
      }
      if (/router_tickets WHERE status IN/.test(sql)) return { rows: [{ tickets_open: '1', events_24h: '2', guards_triggered: '0' }] };
      return { rows: [] };
    }
  };
  const srv = createStatusServer({ client, port: 0 });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const page = await fetch(base + '/settings');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /成员档位/);

  const settings = await (await fetch(base + '/api/settings')).json();
  assert.equal(settings.ok, true);
  assert.ok(Object.keys(settings.seats).includes('kilo'));

  const post = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seats: { kilo: 'local-code' } }) });
  assert.equal(post.status, 200);
  const saved = await (await fetch(base + '/api/settings')).json();
  assert.equal(saved.seats.kilo, 'local-code');

  const bad = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seats: { ghost: 'inherit' } }) });
  assert.equal(bad.status, 400);
  const badJson = await bad.json();
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error.code, 'SETTINGS_UNKNOWN_SEAT');
  assert.equal(badJson.error.title, '成员名不存在');
  assert.ok(badJson.error.fix.length >= 2);
  assert.equal(hasStack(JSON.stringify(badJson)), false);

  const postPage = await fetch(base + '/settings', { method: 'POST' });
  assert.equal(postPage.status, 405);

  const root = await fetch(base + '/', { headers: { accept: 'text/html' }, redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/router-ops');

  const jsonRoot = await fetch(base + '/');
  assert.equal(jsonRoot.status, 200);
  const body = await jsonRoot.json();
  assert.equal(typeof body.tickets_open, 'number');
  assert.ok(body.routing && Array.isArray(body.routing.last_routes));

  const reload = await fetch(base + '/api/reload', { method: 'POST' });
  assert.equal(reload.status, 200);
  assert.equal((await reload.json()).reloaded, true);

  const groups = await (await fetch(base + '/api/groups')).json();
  assert.ok(groups.seats.includes('kilo'));
  assert.equal((await fetch(base + '/nope')).status, 404);
});
