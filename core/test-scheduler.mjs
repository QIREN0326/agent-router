// Phase3 · 调度增强单测（无 PG 用注入假件；不触真实席位/不写库）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BoardPg } from '../core/board-pg.mjs';
import {
  dispatchKey, ensureDispatchTicket, classifyEvent, attachEventPersistence,
  truncateReport, validateWorktree, EVENT_TYPES, REPORT_LIMIT
} from '../core/scheduler-pg.mjs';

class FakeClient {
  constructor() {
    this.nextId = 0;
    this.tickets = new Map();
    this.byId = new Map();
  }
  async query(sql, params = []) {
    if (sql.includes("nextval('router_tickets_id_seq')")) return { rows: [{ n: ++this.nextId }] };
    if (sql.startsWith('INSERT INTO router_tickets')) {
      const [id, key, taskId, title, spec, assignee, blocked, isolated, result, artifacts, by] = params;
      if (this.tickets.has(key)) return { rows: [] };
      const row = {
        id, idempotency_key: key, task_id: taskId, title, spec, assignee, status: 'pending', version: 0,
        blocked_by: JSON.parse(blocked), isolated, result, artifacts: JSON.parse(artifacts), created_by: by,
        created_at: new Date(), updated_at: new Date(), updated_by: null,
        lease_owner: null, lease_expires_at: null, started_at: null, finished_at: null
      };
      this.tickets.set(key, row); this.byId.set(Number(id), row);
      return { rows: [row] };
    }
    if (sql.includes('WHERE idempotency_key=$1')) return { rows: [this.tickets.get(params[0])].filter(Boolean) };
    if (sql.startsWith('SELECT * FROM router_tickets WHERE id=$1')) return { rows: [this.byId.get(Number(params[0]))].filter(Boolean) };
    throw new Error(`unhandled SQL: ${sql.slice(0, 60)}`);
  }
}

test('a · 幂等派发：同任务同轮次重复派发被去重；换轮次生成新票', async () => {
  const client = new FakeClient();
  const boardPg = new BoardPg({ client });
  const task = { id: 'T1', title: 'x', spec: 's', assignee: 'worker', blocked_by: [], isolated: true };
  assert.equal(dispatchKey('T1', 0), 'dispatch:T1:r0');
  const a = await ensureDispatchTicket(boardPg, { task, round: 0 });
  const b = await ensureDispatchTicket(boardPg, { task, round: 0 });
  const c = await ensureDispatchTicket(boardPg, { task, round: 1 });
  assert.equal(a.id, 'T1');
  assert.equal(b.id, 'T1');
  assert.equal(b.deduped, true);
  assert.notEqual(c.id, 'T1');
  assert.equal(client.tickets.size, 2);
});

test('b · 四事件落库：done / failed / timeout / human 各一条', async () => {
  const board = new EventEmitter();
  const scheduler = new EventEmitter();
  const seen = [];
  const boardPg = { appendEvent: async (id, type, actor, payload) => { seen.push({ id, type, payload }); return { acked: true, seq: seen.length }; } };
  const detach = attachEventPersistence({ board, scheduler, boardPg, logger: () => {} });
  try {
    board.emit('task:updated', { id: 'T1', status: 'done', title: 'd' });
    board.emit('task:updated', { id: 'T2', status: 'failed', title: 'f' });
    scheduler.emit('error', new Error('进程超时被终止 (600s)'), { id: 'T3' });
    board.emit('message', { task_id: 'T4', severity: 'major', from: 'a', to: 'manager', content: 'need human' });
    await new Promise(r => setImmediate(r));
    assert.deepEqual(seen.map(s => s.type), [EVENT_TYPES.DONE, EVENT_TYPES.FAILED, EVENT_TYPES.TIMEOUT, EVENT_TYPES.HUMAN]);
    assert.deepEqual(seen.map(s => s.id), ['T1', 'T2', 'T3', 'T4']);
  } finally {
    detach();
  }
});

test('b2 · fail-open：事件写库抛异常不影响 emit 与派发', async () => {
  const board = new EventEmitter();
  const boardPg = { appendEvent: async () => { throw new Error('db down'); } };
  const logs = [];
  const detach = attachEventPersistence({ board, scheduler: null, boardPg, logger: m => logs.push(m) });
  try {
    assert.doesNotThrow(() => board.emit('task:updated', { id: 'T1', status: 'done' }));
    await new Promise(r => setImmediate(r));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /fail-open/);
  } finally {
    detach();
  }
});

test('c · 截断：>4000 字符截断并带 get_task 指针，全文长度回传', () => {
  const full = 'x'.repeat(REPORT_LIMIT + 1200);
  const r = truncateReport(full, { taskId: 'T9', fullPath: 'D:/tmp/r.txt' });
  assert.equal(r.truncated, true);
  assert.equal(r.fullLength, full.length);
  assert.equal(r.fullPath, 'D:/tmp/r.txt');
  assert.ok(r.text.startsWith(full.slice(0, REPORT_LIMIT)));
  assert.match(r.text, /报告已截断.*get_task\("T9"\)/);
  const short = truncateReport('ok', { taskId: 'T9' });
  assert.equal(short.truncated, false);
  assert.equal(short.text, 'ok');
});

test('d · worktree 校验：干净放行；脏/缺失/非目录拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-test-'));
  try {
    const ok = await validateWorktree(dir, { exec: async () => ({ stdout: '' }) });
    assert.equal(ok.ok, true);

    await assert.rejects(
      () => validateWorktree(dir, { exec: async () => ({ stdout: ' M dirty.txt\n' }) }),
      /worktree 不干净，拒绝派发/
    );
    await assert.rejects(
      () => validateWorktree(path.join(dir, 'missing'), { exec: async () => ({ stdout: '' }) }),
      /worktree 不存在/
    );
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'x');
    await assert.rejects(
      () => validateWorktree(file, { exec: async () => ({ stdout: '' }) }),
      /不是目录/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('分类器：非四类事件返回 null（不入库）', () => {
  assert.equal(classifyEvent('task:updated', { status: 'in_progress' }), null);
  assert.equal(classifyEvent('message', { severity: 'minor' }), null);
  assert.equal(classifyEvent('started', {}), null);
});
