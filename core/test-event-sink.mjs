// R-02 · event-sink 单测（无网络：注入假 fetch；不写库、不触真实席位）
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { emitToBus, buildEnvelope } from '../core/event-sink.mjs';
import { attachEventPersistence, EVENT_TYPES } from '../core/scheduler-pg.mjs';

const okFetch = (calls, status = 200) => async (url, init) => {
  calls.push({ url, init });
  return { ok: status >= 200 && status < 300, status };
};

test('a · env 未设 ROUTER_EVENT_SINK：完全不发（零行为变化）', async () => {
  const calls = [];
  const logs = [];
  const r = await emitToBus(
    { ticket: 'T1', event_type: 'task:done', payload: { x: 1 } },
    { env: {}, fetchImpl: okFetch(calls), logger: m => logs.push(m) }
  );
  assert.equal(r.skipped, true);
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0, '未设置 env 时不得发起任何网络请求');
  assert.equal(logs.length, 0, '未设置 env 时不得产生日志噪音');
});

test('b · 成功发送：POST JSON，信封形状 = ticket/event_type/payload/ts', async () => {
  const calls = [];
  const r = await emitToBus(
    { ticket: 'T-42', event_type: 'task:done', payload: { status: 'done' } },
    { env: { ROUTER_EVENT_SINK: 'http://127.0.0.1:5678/webhook/router-event' }, fetchImpl: okFetch(calls) }
  );
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:5678/webhook/router-event');
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].init.headers['content-type'], /application\/json/);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(body).sort(), ['event_type', 'payload', 'ticket', 'ts']);
  assert.equal(body.ticket, 'T-42');
  assert.equal(body.event_type, 'task:done');
  assert.deepEqual(body.payload, { status: 'done' });
  assert.match(body.ts, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(calls[0].init.signal, '必须带 AbortSignal 以支持 5s 超时');
});

test('c · 发送失败（非 2xx / 抛错）：fail-open，只记 stderr，不抛', async () => {
  const logs = [];
  const r1 = await emitToBus(
    { ticket: 'T1', event_type: 'task:failed', payload: {} },
    { env: { ROUTER_EVENT_SINK: 'http://x/y' }, fetchImpl: okFetch([], 500), logger: m => logs.push(m) }
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 500);

  const r2 = await emitToBus(
    { ticket: 'T2', event_type: 'task:failed', payload: {} },
    { env: { ROUTER_EVENT_SINK: 'http://x/y' }, fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, logger: m => logs.push(m) }
  );
  assert.equal(r2.ok, false);
  assert.match(r2.error, /ECONNREFUSED/);
  assert.equal(logs.length, 2);
  assert.ok(logs.every(m => /fail-open/.test(m)));
});

test('d · 超时：无响应时按 timeoutMs abort，仍 fail-open', async () => {
  const logs = [];
  const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      reject(e);
    });
  });
  const started = Date.now();
  const r = await emitToBus(
    { ticket: 'T3', event_type: 'task:timeout', payload: {} },
    { env: { ROUTER_EVENT_SINK: 'http://x/y' }, fetchImpl: hangingFetch, timeoutMs: 50, logger: m => logs.push(m) }
  );
  assert.equal(r.ok, false);
  assert.ok(Date.now() - started < 2000, '必须由超时而非真实等待结束');
  assert.match(logs[0], /超时 50ms/);
});

test('e · payload 形状脱敏：不含 key / 口令 / token / credential（含嵌套）', async () => {
  const calls = [];
  await emitToBus(
    {
      ticket: 'T9', event_type: 'human:intervention',
      payload: {
        note: 'ok',
        api_key: 'sk-should-not-leak',
        password: 'p@ss-should-not-leak',
        nested: { token: 'tok-should-not-leak', Authorization: 'Bearer x', keep: 1 },
        list: [{ secret: 's-should-not-leak' }]
      }
    },
    { env: { ROUTER_EVENT_SINK: 'http://x/y' }, fetchImpl: okFetch(calls) }
  );
  const raw = calls[0].init.body;
  for (const banned of ['should-not-leak', 'Bearer x']) {
    assert.equal(raw.includes(banned), false, `出站 body 不得含 ${banned}`);
  }
  const body = JSON.parse(raw);
  assert.equal(body.payload.api_key, '[REDACTED]');
  assert.equal(body.payload.password, '[REDACTED]');
  assert.equal(body.payload.nested.token, '[REDACTED]');
  assert.equal(body.payload.nested.Authorization, '[REDACTED]');
  assert.equal(body.payload.list[0].secret, '[REDACTED]');
  assert.equal(body.payload.note, 'ok');
  assert.equal(body.payload.nested.keep, 1);
});

test('f · 信封构造函数本身可独立断言，且不改写入参对象', () => {
  const payload = { a: 1, key: 'k' };
  const env = buildEnvelope({ ticket: 7, event_type: 'task:done', payload });
  assert.equal(env.ticket, '7');
  assert.equal(env.payload.key, '[REDACTED]');
  assert.equal(payload.key, 'k', 'buildEnvelope 不得修改调用方对象');
});

test('g · 接线：仅落库 ack 后 fire-and-forget 推送，不阻塞、失败不反噬', async () => {
  const board = new EventEmitter();
  const sent = [];
  let resolveBus;
  const emitBus = arg => { sent.push(arg); return new Promise(r => { resolveBus = r; }); };
  const boardPg = { appendEvent: async () => ({ acked: true, seq: 1 }) };
  const detach = attachEventPersistence({ board, scheduler: null, boardPg, logger: () => {}, emitBus });
  try {
    // emit 同步返回即证明 persist 未 await 总线 Promise
    board.emit('task:updated', { id: 'T1', status: 'done', title: 'd' });
    await new Promise(r => setImmediate(r));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { ticket: 'T1', event_type: EVENT_TYPES.DONE, payload: { status: 'done', title: 'd' } });
    resolveBus({ ok: true });
  } finally {
    detach();
  }
});

test('h · 接线 fail-open：未 ack / appendEvent 抛错 / emitBus 抛错均不影响事件流', async () => {
  const run = async (boardPg, emitBus, logs) => {
    const board = new EventEmitter();
    const detach = attachEventPersistence({ board, scheduler: null, boardPg, logger: m => logs.push(m), emitBus });
    try {
      assert.doesNotThrow(() => board.emit('task:updated', { id: 'T1', status: 'done' }));
      await new Promise(r => setImmediate(r));
    } finally {
      detach();
    }
  };

  const logs1 = [];
  let called = 0;
  await run({ appendEvent: async () => ({ acked: false, error: 'db down' }) }, () => { called++; }, logs1);
  assert.equal(called, 0, '未 ack 不得推送总线');
  assert.match(logs1[0], /fail-open/);

  const logs2 = [];
  await run({ appendEvent: async () => { throw new Error('db dead'); } }, () => { called++; }, logs2);
  assert.equal(called, 0, '写库异常不得推送总线');

  const logs3 = [];
  await run({ appendEvent: async () => ({ acked: true }) }, () => { throw new Error('sink boom'); }, logs3);
  assert.equal(logs3.length, 0, 'sink 同步异常被吞（fail-open），不产生误导日志');
});
