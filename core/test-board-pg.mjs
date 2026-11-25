// Phase2 · board-pg 单测：全部使用注入的假 client，无 PG 也能回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BoardPg, CasConflictError } from '../core/board-pg.mjs';

class FakeClient {
  constructor() {
    this.nextId = 0;
    this.tickets = new Map(); // key -> row
    this.byId = new Map();
    this.events = [];
    this.messages = [];
    this.failEvents = false;
  }

  #rowById(id) { return this.byId.get(Number(id)) || null; }

  async query(sql, params = []) {
    if (sql.includes("nextval('router_tickets_id_seq')")) {
      return { rows: [{ n: ++this.nextId }] };
    }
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
    if (sql.includes('WHERE idempotency_key=$1')) {
      return { rows: [this.tickets.get(params[0])].filter(Boolean) };
    }
    if (sql.startsWith('SELECT * FROM router_tickets WHERE id=$1')) {
      return { rows: [this.#rowById(params[0])].filter(Boolean) };
    }
    if (sql.startsWith('UPDATE router_tickets')) {
      const row = this.#rowById(params[0]);
      if (!row) return { rows: [] };
      if (row.version !== Number(params[1])) return { rows: [] }; // CAS 未命中
      Object.assign(row, {
        title: params[2], spec: params[3], assignee: params[4], status: params[5], result: params[6],
        blocked_by: JSON.parse(params[7]), isolated: params[8], artifacts: JSON.parse(params[9]),
        lease_owner: params[10], lease_expires_at: params[11], updated_by: params[12],
        version: row.version + 1, updated_at: new Date()
      });
      return { rows: [row] };
    }
    if (sql.startsWith('INSERT INTO router_task_events')) {
      if (this.failEvents) throw new Error('event insert failed');
      const seq = this.events.length + 1;
      this.events.push({ seq, params });
      return { rows: [{ seq, created_at: new Date() }] };
    }
    if (sql.startsWith('INSERT INTO router_messages')) {
      const [ticket, from, to, severity, content] = params;
      const row = { id: this.messages.length + 1, ticket_id: ticket, from_agent: from, to_agent: to, severity, content, read: false, created_at: new Date() };
      this.messages.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('SELECT * FROM router_messages')) {
      return { rows: this.messages.filter(m => m.to_agent === params[0] || m.to_agent === '*') };
    }
    if (sql.startsWith('UPDATE router_messages')) {
      for (const m of this.messages) if (params[0].includes(m.id)) m.read = true;
      return { rows: [] };
    }
    throw new Error(`unhandled SQL: ${sql.slice(0, 80)}`);
  }
}

test('幂等键重复提交：第二次被去重，返回同一任务', async () => {
  const client = new FakeClient();
  const board = new BoardPg({ client });
  const a = await board.createTask({ title: 't', assignee: 'kilo', idempotency_key: 'k-1' }, 'tester');
  const b = await board.createTask({ title: 't', assignee: 'kilo', idempotency_key: 'k-1' }, 'tester');
  assert.equal(a.id, 'T1');
  assert.equal(b.id, 'T1');
  assert.equal(b.deduped, true);
  assert.equal(client.tickets.size, 1);
});

test('CAS 版本冲突：错误 expected_version → CasConflictError；正确版本成功', async () => {
  const client = new FakeClient();
  const board = new BoardPg({ client });
  await board.createTask({ title: 't', assignee: 'kilo', idempotency_key: 'k-2' }, 'tester');
  await assert.rejects(
    () => board.updateTask('T1', { status: 'in_progress', expected_version: 99 }, 'router'),
    err => err instanceof CasConflictError && /版本冲突/.test(err.message)
  );
  const ok = await board.updateTask('T1', { status: 'in_progress', expected_version: 0 }, 'router');
  assert.equal(ok.version, 1);
  assert.equal(ok.status, 'in_progress');
});

test('事件 ack：写库成功才 acked=true；失败返回 acked=false 不抛', async () => {
  const client = new FakeClient();
  const board = new BoardPg({ client });
  const ok = await board.appendEvent(1, 'task:created', 'tester', { title: 't' });
  assert.equal(ok.acked, true);
  assert.equal(ok.seq, 1);
  client.failEvents = true;
  const bad = await board.appendEvent(1, 'task:updated', 'tester', {});
  assert.equal(bad.acked, false);
  assert.match(bad.error, /failed/);
});

test('消息分级：major/minor 合法；非法值明确报错', async () => {
  const client = new FakeClient();
  const board = new BoardPg({ client });
  const m = await board.sendMessage({ from: 'a', to: 'b', content: 'hi', severity: 'major' });
  assert.equal(m.severity, 'major');
  await assert.rejects(() => board.sendMessage({ from: 'a', to: 'b', content: 'x', severity: 'urgent' }), /severity/);
});

test('finish：事件 ack 成功才返回 finished；失败抛错', async () => {
  const client = new FakeClient();
  const board = new BoardPg({ client });
  const fin = await board.finish('done', 'router');
  assert.equal(fin.summary, 'done');
  client.failEvents = true;
  await assert.rejects(() => board.finish('again', 'router'), /finish 事件写库失败/);
});
