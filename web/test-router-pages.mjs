// Phase6 · 三只读面板单测：HTTP 200 + DOM 钩子 + 零写静态检查 + ROUTER_PAGES=off
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStatusServer } from '../web/router-status.mjs';

const fakeClient = {
  async query(sql) {
    if (sql.includes('AS tickets_open')) {
      return { rows: [{ tickets_open: '2', events_24h: '9', guards_triggered: '3' }] };
    }
    if (sql.includes('WHERE ticket_id=$1')) {
      return { rows: [{ seq: 11, event_type: 'task:done', actor: 'router', created_at: '2026-11-06T00:00:00Z' }] };
    }
    if (sql.includes('FROM router_tickets WHERE status IN')) {
      return { rows: [{ id: 7, title: 'demo task', assignee: 'worker', status: 'pending' }] };
    }
    if (sql.includes('ORDER BY seq DESC')) {
      return { rows: [{ seq: 12, event_type: 'task:done', actor: 'router', created_at: '2026-11-06T00:00:00Z' }] };
    }
    if (sql.includes("payload->>'guard'")) return { rows: [{ n: '0' }] };
    if (sql.includes("event_type='guard:blocked'")) return { rows: [{ n: '3' }] };
    throw new Error('unhandled SQL: ' + sql.slice(0, 60));
  }
};

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pages-test-'));
  const spanFile = path.join(dir, 'spans.jsonl');
  fs.writeFileSync(spanFile, [
    JSON.stringify({ span_id: 'T7:s1', ticket: 'T7', agent: 'worker', parent: null, verdict: 'dispatched', ms: 5, ok: true, depth: 0, summary: 'd' }),
    JSON.stringify({ span_id: 'T8:s1', ticket: 'T8', agent: 'worker', parent: null, verdict: 'PASS', ms: 9, ok: true, depth: 1, summary: 'd' })
  ].join('\n') + '\n');
  return { dir, spanFile };
};

const start = async (opts) => {
  const srv = createStatusServer({ client: fakeClient, port: 0, ...opts });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
};

test('三路由 200 + 关键 DOM 钩子', async () => {
  const { dir, spanFile } = setup();
  const { srv, base } = await start({ spanPath: spanFile });
  try {
    const expects = {
      '/router-ops': ['data-panel="ops"', 'id="ops-tickets"', 'id="ops-events"', 'id="ops-guards"', 'id="ops-breaker"', 'data-panel="ops-progress"', 'id="ops-progress"', 'id="ops-progress-detail"'],
      '/router-delivery': ['data-panel="delivery-spans"', 'id="delivery-spans"', 'id="ticket-id"', 'id="delivery-timeline"'],
      '/router-portal': ['data-panel="portal"', 'id="portal-open"', 'id="portal-events"', 'id="portal-spans"', 'id="portal-guards"']
    };
    for (const [route, hooks] of Object.entries(expects)) {
      const r = await fetch(base + route);
      assert.equal(r.status, 200, route);
      assert.match(r.headers.get('content-type'), /text\/html/);
      const html = await r.text();
      for (const h of hooks) assert.ok(html.includes(h), `${route} missing ${h}`);
    }
  } finally {
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('只读数据接口：/api/ops · /api/delivery · /api/ticket', async () => {
  const { dir, spanFile } = setup();
  const { srv, base } = await start({ spanPath: spanFile });
  try {
    const ops = await (await fetch(base + '/api/ops')).json();
    assert.equal(ops.tickets.length, 1);
    assert.equal(ops.guards_triggered, 3);
    assert.equal(ops.halted, false);
    assert.ok(Array.isArray(ops.routing?.last_routes), '/api/ops must expose routing.last_routes');
    assert.equal(ops.routing.volatile, true);

    const del = await (await fetch(base + '/api/delivery')).json();
    assert.equal(del.spans.length, 2);

    const t = await (await fetch(base + '/api/ticket?id=T7')).json();
    assert.equal(t.ticket, 'T7');
    assert.equal(t.events.length, 1);
    assert.equal(t.spans.length, 1);
    assert.equal(t.spans[0].span_id, 'T7:s1');
  } finally {
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('零写静态检查：无 form / 无 POST·PUT·DELETE·PATCH 取数', () => {
  // R5 起 settings 页是唯一新增写面（保存成员档位 → POST /api/settings）；其余仍零写。
  for (const f of ['web/router-pages.mjs', 'web/router-status.mjs']) {
    const src = fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.ok(!/<form/i.test(src), `${f} contains <form`);
    assert.ok(!/method\s*:\s*['"](PUT|DELETE|PATCH)/i.test(src), `${f} contains write method`);
  }
  const pages = fs.readFileSync(new URL('../web/router-pages.mjs', import.meta.url), 'utf8');
  for (const m of pages.matchAll(/fetch\(([^\n]*)\n?([^\n]*)/g)) {
    const block = m[0];
    if (!/method\s*:\s*['"]POST/i.test(block)) continue;
    assert.match(block, /\/api\/settings/, '唯一允许的页面写调用是 POST /api/settings');
  }
  const status = fs.readFileSync(new URL('../web/router-status.mjs', import.meta.url), 'utf8');
  assert.ok(!/method\s*:\s*['"]POST/i.test(status), 'router-status.mjs 不应出现客户端写调用字面量');
});

test('ROUTER_PAGES=off：三路由 404；POST 仍 405', async () => {
  const { dir, spanFile } = setup();
  const prev = process.env.ROUTER_PAGES;
  process.env.ROUTER_PAGES = 'off';
  const { srv, base } = await start({ spanPath: spanFile });
  try {
    for (const route of ['/router-ops', '/router-delivery', '/router-portal']) {
      const r = await fetch(base + route);
      assert.equal(r.status, 404, route);
    }
    const p = await fetch(base + '/router-ops', { method: 'POST' });
    assert.equal(p.status, 405);
  } finally {
    if (prev === undefined) delete process.env.ROUTER_PAGES; else process.env.ROUTER_PAGES = prev;
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('L31b · /api/ops 新列透传 + 统一进度页 SSR 钩子（A 案）', async () => {
  const { dir, spanFile } = setup();
  const rich = {
    async query(sql) {
      if (sql.includes('FROM router_tickets WHERE status IN')) return { rows: [{
        id: 9, title: '统一调度', assignee: 'worker', status: 'in_progress',
        claim_state: 'CLAIMED', checkout_run_id: 'r-checkout-9', execution_run_id: 'r-exec-9',
        started_at: '2026-11-27T01:00:00Z', finished_at: null
      }] };
      if (sql.includes('FROM router_tickets ORDER BY id')) return { rows: [] };
      if (sql.includes('ORDER BY seq DESC')) return { rows: [] };
      if (sql.includes("payload->>'guard'")) return { rows: [{ n: '0' }] };
      if (sql.includes("event_type='guard:blocked'")) return { rows: [{ n: '0' }] };
      throw new Error('unhandled SQL: ' + sql.slice(0, 60));
    }
  };
  const srv = createStatusServer({ client: rich, port: 0, spanPath: spanFile });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ops = await (await fetch(base + '/api/ops')).json();
    const t = ops.tickets[0];
    assert.equal(t.claim_state, 'CLAIMED');
    assert.equal(t.checkout_run_id, 'r-checkout-9');
    assert.equal(t.execution_run_id, 'r-exec-9');
    assert.equal(t.started_at, '2026-11-27T01:00:00Z');
    assert.ok('finished_at' in t);
    assert.ok(Array.isArray(ops.routing.last_routes));

    const html = await (await fetch(base + '/router-ops')).text();
    for (const hook of ['data-panel="ops-progress"', 'id="ops-progress"', 'claim_state', 'checkout_run_id', "/api/ticket?id=", 'style="width:']) {
      assert.ok(html.includes(hook), 'router-ops missing ' + hook);
    }
  } finally {
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
