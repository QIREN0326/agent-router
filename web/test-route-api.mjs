// OWNER: FACTORY
// MAG-2 单测：只读 /api/route + /api/groups、写 /api/reload 热载、GET / 的 last_routes 环、
// POST 非 reload 404；全部用临时端口与临时配置目录，不占 3931。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStatusServer } from '../web/router-status.mjs';

const REPO_CFG = new URL('../core/agent-providers.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mag2-'));
  const providers = path.join(dir, 'providers.json');
  fs.copyFileSync(REPO_CFG, providers);
  fs.writeFileSync(path.join(dir, 'served.json'),
    JSON.stringify({ kilo: '2026-11-08T00:00:00Z', opencode: '2026-11-08T01:00:00Z' }));
  fs.writeFileSync(path.join(dir, 'affinity.json'),
    JSON.stringify({ sessions: { s1: { group: 'agent-code', seat: 'cline', ts: Date.now() } }, failed: {} }));
  const routerCfg = path.join(dir, 'router-config.json');
  fs.writeFileSync(routerCfg, JSON.stringify({ port: 1, backend: 'pg', pg_url: '', allowlist: ['router'] }));
  const spans = path.join(dir, 'spans.jsonl');
  fs.writeFileSync(spans, JSON.stringify({ span_id: 'S1:s1', ticket: 'S1', agent: 'router', parent: null, verdict: 'dispatched', ms: 1, ok: true, depth: 0, summary: 'demo' }) + '\n');
  const old = {
    ROUTER_AGENT_PROVIDERS: process.env.ROUTER_AGENT_PROVIDERS,
    ROUTER_STATE_DIR: process.env.ROUTER_STATE_DIR,
    ROUTER_CONFIG_PATH: process.env.ROUTER_CONFIG_PATH,
    ROUTER_SPAN_PATH: process.env.ROUTER_SPAN_PATH
  };
  process.env.ROUTER_AGENT_PROVIDERS = providers;
  process.env.ROUTER_STATE_DIR = dir;
  process.env.ROUTER_CONFIG_PATH = routerCfg;
  process.env.ROUTER_SPAN_PATH = spans;
  return { dir, providers, routerCfg, spans, old };
}

function restoreEnv(old) {
  for (const [k, v] of Object.entries(old)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const stubClient = { async query() { return { rows: [{}] }; }, async end() {} };

async function start() {
  const srv = createStatusServer({ client: stubClient, port: 0 });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { srv, port, base: `http://127.0.0.1:${port}` };
}

test('MAG-2 · 路由 HTTP 端点套件', async (t) => {
  const env = setupEnv();
  const { srv, port, base } = await start();
  t.after(async () => {
    await new Promise(r => srv.close(r));
    restoreEnv(env.old);
    fs.rmSync(env.dir, { recursive: true, force: true });
  });

  await t.test('临时端口（不占 3931/3932）', () => {
    assert.notEqual(port, 3931);
    assert.notEqual(port, 3932);
  });

  await t.test('/api/route：intent 命中 + affinity 粘（cline 置顶）', async () => {
    const r = await fetch(base + '/api/route?intent=' + encodeURIComponent('代码修复') + '&session=s1');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.group, 'agent-code');
    assert.deepEqual(j.order, ['cline', 'kilo', 'opencode']);
    assert.equal(j.affinity_hit, true);
    assert.ok(j.order.length > 0);
  });

  await t.test('/api/route：caller 生效 + 无粘', async () => {
    const r = await fetch(base + '/api/route?intent=' + encodeURIComponent('随便') + '&caller=page');
    const j = await r.json();
    assert.equal(j.group, 'agent-page');
    assert.deepEqual(j.order, ['opencode', 'cline']);
    assert.equal(j.affinity_hit, false);
  });

  await t.test('/api/groups：名单 + served 时间戳', async () => {
    const r = await fetch(base + '/api/groups');
    assert.equal(r.status, 200);
    const g = await r.json();
    assert.deepEqual(g.seats, ['opencode', 'kilo', 'omp', 'cline', 'pi']);
    assert.deepEqual(g.groups['agent-code'].members, ['kilo', 'opencode', 'cline']);
    assert.equal(g.groups['agent-auto'].served.kilo, '2026-11-08T00:00:00Z');
  });

  await t.test('GET / 聚合：routing.last_routes 环（volatile）', async () => {
    const r = await fetch(base + '/');
    assert.equal(r.status, 200);
    const root = await r.json();
    assert.equal(root.routing.volatile, true);
    assert.ok(root.routing.last_routes.length >= 2);
    const last = root.routing.last_routes.at(-1);
    for (const k of ['at', 'intent', 'group', 'order', 'affinity_hit']) assert.ok(k in last, 'missing ' + k);
  });

  await t.test('POST 非 reload 路径 → 404', async () => {
    let r = await fetch(base + '/api/route', { method: 'POST' });
    assert.equal(r.status, 404);
    r = await fetch(base + '/api/anything', { method: 'POST' });
    assert.equal(r.status, 404);
  });

  await t.test('热载：改 groups 文件 → POST reload → /api/groups 即变', async () => {
    const before = await (await fetch(base + '/api/groups')).json();
    assert.deepEqual(before.groups['agent-auto'].members, ['kilo', 'opencode', 'omp', 'cline', 'pi']);
    const doc = JSON.parse(fs.readFileSync(env.providers, 'utf8'));
    doc.groups['agent-auto'].members = ['pi', 'cline', 'omp', 'opencode', 'kilo'];
    fs.writeFileSync(env.providers, JSON.stringify(doc, null, 2));
    const r = await fetch(base + '/api/reload', { method: 'POST' });
    assert.equal(r.status, 200);
    const rl = await r.json();
    assert.equal(rl.reloaded, true);
    assert.equal(rl.groups, 5);
    const after = await (await fetch(base + '/api/groups')).json();
    assert.deepEqual(after.groups['agent-auto'].members, ['pi', 'cline', 'omp', 'opencode', 'kilo']);
  });

  await t.test('坏配置 reload → 503 reloaded:false，服务不崩', async () => {
    fs.writeFileSync(env.providers, '{broken');
    const r = await fetch(base + '/api/reload', { method: 'POST' });
    assert.equal(r.status, 503);
    const bad = await r.json();
    assert.equal(bad.reloaded, false);
    const g = await fetch(base + '/api/groups');
    assert.equal(g.status, 503);
  });
});

test('MAG-5 · / 内容协商：Accept text/html → 302 /router-ops；默认 → 200 JSON；ops 页含 groups/last_routes', async (t) => {
  const env = setupEnv();
  const { srv, base } = await start();
  t.after(async () => {
    await new Promise(r => srv.close(r));
    restoreEnv(env.old);
    fs.rmSync(env.dir, { recursive: true, force: true });
  });

  // 浏览器默认 Accept（含 text/html）→ 302 人类面板
  const r1 = await fetch(base + '/', { redirect: 'manual', headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } });
  assert.equal(r1.status, 302);
  assert.equal(r1.headers.get('location'), '/router-ops');

  // curl 默认（不主动带 text/html）→ 200 JSON 且形状不变
  const r2 = await fetch(base + '/', { redirect: 'manual', headers: { accept: '*/*' } });
  assert.equal(r2.status, 200);
  const body = await r2.json();
  assert.ok('tickets_open' in body, 'JSON 形状不得变');
  assert.ok('events_24h' in body);
  assert.ok(Array.isArray(body.routing.last_routes));

  // ops 页（人类可读）含 groups / last_routes / affinity 三块
  const r3 = await fetch(base + '/router-ops');
  assert.equal(r3.status, 200);
  const html = await r3.text();
  assert.ok(html.includes('groups'), 'ops 页须含 groups');
  assert.ok(html.includes('last_routes'), 'ops 页须含 last_routes');
  assert.ok(html.includes('affinity'), 'ops 页须含 affinity');
});
