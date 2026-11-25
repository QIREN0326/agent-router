// Phase5 · Span 单测：11 字段 / 截断 / guard 拒绝留痕 / 写盘 fail-open / 状态页只读
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SPAN_FIELDS, openSpan, closeSpan, toRef } from '../core/span.mjs';
import { ensureDispatchTicket } from '../core/scheduler-pg.mjs';
import { collectStatus, createStatusServer, spans24h } from '../web/router-status.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'span-test-'));

const withSpanPath = async (file, fn) => {
  const prev = process.env.ROUTER_SPAN_PATH;
  process.env.ROUTER_SPAN_PATH = file;
  try { return await fn(); }
  finally { if (prev === undefined) delete process.env.ROUTER_SPAN_PATH; else process.env.ROUTER_SPAN_PATH = prev; }
};

const readLines = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));

test('open/close：落一行且 11 字段齐全', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'spans.jsonl');
  try {
    await withSpanPath(file, () => {
      const id = openSpan({ ticket: 'T1', agent: 'worker', parent: 'T0', input: 'spec text', depth: 2 });
      assert.equal(id, 'T1:s1');
      closeSpan({ span_id: id, ok: true, summary: 'done', ms: 12, verdict: 'PASS', output: 'report' });
    });
    const [line] = readLines(file);
    assert.deepEqual(Object.keys(line).sort(), [...SPAN_FIELDS].sort());
    assert.equal(line.ticket, 'T1');
    assert.equal(line.agent, 'worker');
    assert.equal(line.parent, 'T0');
    assert.equal(line.ms, 12);
    assert.equal(line.ok, true);
    assert.equal(line.verdict, 'PASS');
    assert.equal(line.depth, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('截断：input/output 超 4000 → 只存截断摘要（禁全文）', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'spans.jsonl');
  const big = 'x'.repeat(5000);
  try {
    await withSpanPath(file, () => {
      const id = openSpan({ ticket: 'T2', agent: 'worker', input: big });
      closeSpan({ span_id: id, ok: true, summary: 's', output: big });
    });
    const [line] = readLines(file);
    assert.ok(line.input_ref.length <= 4030, `input_ref len=${line.input_ref.length}`);
    assert.ok(line.output_ref.length <= 4030, `output_ref len=${line.output_ref.length}`);
    assert.match(line.input_ref, /truncated 5000/);
    assert.match(line.output_ref, /truncated 5000/);
    assert.equal(toRef(null), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('guard 拒绝分支：也写一条 ok=false 的 span', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'spans.jsonl');
  const boardPg = { appendEvent: async () => ({ acked: true }), createTask: async () => ({ id: 'T3' }) };
  try {
    await withSpanPath(file, async () => {
      const r = await ensureDispatchTicket(boardPg, {
        task: { id: 'T3', title: 'x', assignee: 'worker' },
        round: 41, counts: { rounds: 41, stalls: 0, resets: 0 }
      });
      assert.equal(r.ok, false);
    });
    const [line] = readLines(file);
    assert.equal(line.ticket, 'T3');
    assert.equal(line.ok, false);
    assert.equal(line.verdict, 'guard:halt');
    assert.match(line.summary, /熔断守卫/);
    assert.match(line.output_ref, /熔断守卫/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('写盘失败 fail-open：不抛，返回记录，stderr 告警', async () => {
  const dir = tmpDir();
  const prevWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = chunk => { stderr += String(chunk); return true; };
  try {
    await withSpanPath(dir, () => { // 路径是目录 → append 必失败
      const id = openSpan({ ticket: 'T4', agent: 'worker', input: 'x' });
      assert.doesNotThrow(() => closeSpan({ span_id: id, ok: true, summary: 's' }));
    });
    assert.match(stderr, /\[span\] 写盘失败（fail-open）/);
  } finally {
    process.stderr.write = prevWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('状态页聚合：假 client + span 文件 → 四数字', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'spans.jsonl');
  fs.writeFileSync(file, JSON.stringify({ span_id: 'a' }) + '\n' + JSON.stringify({ span_id: 'b' }) + '\n');
  const client = { query: async () => ({ rows: [{ tickets_open: '3', events_24h: '7', guards_triggered: '2' }] }) };
  try {
    const s = await collectStatus({ client, spanPath: file });
    assert.deepEqual(s, { tickets_open: 3, events_24h: 7, spans_24h: 2, guards_triggered: 2 });
    assert.equal(spans24h(file), 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('状态页 HTTP：GET 200 JSON；POST 405 只读', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'spans.jsonl');
  fs.writeFileSync(file, JSON.stringify({ span_id: 'a' }) + '\n');
  const client = { query: async () => ({ rows: [{ tickets_open: 1, events_24h: 2, guards_triggered: 0 }] }) };
  const srv = createStatusServer({ client, spanPath: file, port: 0 });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.tickets_open, 1);
    assert.equal(body.events_24h, 2);
    assert.equal(body.spans_24h, 1);
    assert.equal(body.guards_triggered, 0);
    // MAG-2：GET / 聚合追加 routing.last_routes（volatile 内存环）
    assert.equal(body.routing.volatile, true);
    assert.ok(Array.isArray(body.routing.last_routes));
    const p = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' });
    assert.equal(p.status, 405);
    assert.match((await p.json()).error, /read-only/);
  } finally {
    await new Promise(resolve => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
