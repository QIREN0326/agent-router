// Phase4 · 三守卫单测（熔断 / 深度 / 白名单 + 派发接线）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldHalt, checkDepth, isAllowed, thresholds, guardEnabled,
  DEFAULT_MAX_ROUNDS, DEFAULT_MAX_STALL, DEFAULT_MAX_RESET
} from '../core/guard.mjs';
import { ensureDispatchTicket } from '../core/scheduler-pg.mjs';

const withEnv = async (patch, fn) => {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) { prev[k] = process.env[k]; process.env[k] = v; }
  try { return await fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
};

test('熔断 · rounds：40 不 halt，41 halt（可读原因）', () => {
  assert.equal(shouldHalt({ rounds: DEFAULT_MAX_ROUNDS }), null);
  const msg = shouldHalt({ rounds: DEFAULT_MAX_ROUNDS + 1 });
  assert.match(msg, /熔断守卫：rounds 41 > 40/);
});

test('熔断 · stalls：5 不 halt，6 halt', () => {
  assert.equal(shouldHalt({ stalls: DEFAULT_MAX_STALL }), null);
  assert.match(shouldHalt({ stalls: DEFAULT_MAX_STALL + 1 }), /stalls 6 > 5/);
});

test('熔断 · resets：3 不 halt，4 halt', () => {
  assert.equal(shouldHalt({ resets: DEFAULT_MAX_RESET }), null);
  assert.match(shouldHalt({ resets: DEFAULT_MAX_RESET + 1 }), /resets 4 > 3/);
});

test('熔断 · 阈值走 env：ROUTER_MAX_ROUNDS=2 → rounds=3 halt', async () => {
  await withEnv({ ROUTER_MAX_ROUNDS: '2' }, () => {
    assert.equal(thresholds().maxRounds, 2);
    assert.match(shouldHalt({ rounds: 3 }), /rounds 3 > 2/);
  });
});

test('深度 · depth 3 允许 / depth 4 拒绝', () => {
  assert.equal(checkDepth(['router', 'coordinator', 'worker']).ok, true);
  const bad = checkDepth(['router', 'coordinator', 'worker', 'leaf']);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /链长 4 超过上限 3/);
});

test('深度 · 叶子（depth=3）再 spawn 拒绝', () => {
  const r = checkDepth(['router', 'coordinator', 'worker'], { spawning: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /depth=3 已是叶子.*禁止再 spawn/);
  assert.equal(checkDepth(['router', 'coordinator'], { spawning: true }).ok, true);
});

test('白名单 · 内置三类允许 / 未知拒绝', () => {
  for (const id of ['router', 'coordinator', 'worker', 'Worker']) assert.equal(isAllowed(id), true);
  assert.equal(isAllowed('ghost-agent'), false);
  assert.equal(isAllowed(''), false);
});

test('白名单 · env 覆盖默认 + herdr 席位 extra', async () => {
  await withEnv({ ROUTER_AGENT_ALLOWLIST: 'kilo, cline' }, () => {
    assert.equal(isAllowed('kilo'), true);
    assert.equal(isAllowed('router'), false);
  });
  assert.equal(isAllowed('w9-pane-agent', { extra: ['w9-pane-agent'] }), true);
});

test('总开关 · ROUTER_GUARD=off 三守卫全放行', async () => {
  await withEnv({ ROUTER_GUARD: 'off' }, () => {
    assert.equal(guardEnabled(), false);
    assert.equal(shouldHalt({ rounds: 999, stalls: 99, resets: 99 }), null);
    assert.equal(checkDepth(['a', 'b', 'c', 'd', 'e']).ok, true);
    assert.equal(isAllowed('ghost-agent'), true);
  });
});

test('接线 · 熔断触发 → 不派发 + guard:blocked 事件落库 + 可读错误', async () => {
  const events = [];
  let created = 0;
  const boardPg = {
    appendEvent: async (id, type, actor, payload) => { events.push({ id, type, payload }); return { acked: true }; },
    createTask: async () => { created++; return { id: 'T1' }; }
  };
  const r = await ensureDispatchTicket(boardPg, {
    task: { id: 'T7', title: 'x', assignee: 'worker' },
    round: 41,
    counts: { rounds: 41, stalls: 0, resets: 0 }
  });
  assert.equal(r.ok, false);
  assert.equal(r.guard, 'halt');
  assert.match(r.error, /熔断守卫/);
  assert.equal(created, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'guard:blocked');
  assert.equal(events[0].id, 'T7');
});

test('接线 · 深度叶子拒绝（chain=3 spawning）', async () => {
  const events = [];
  const boardPg = { appendEvent: async (id, type) => { events.push(type); return { acked: true }; }, createTask: async () => ({ id: 'T1' }) };
  const r = await ensureDispatchTicket(boardPg, {
    task: { id: 'T8', title: 'x', assignee: 'worker' },
    chain: ['router', 'coordinator', 'worker']
  });
  assert.equal(r.ok, false);
  assert.equal(r.guard, 'depth');
  assert.equal(events[0], 'guard:blocked');
});

test('接线 · 合法派发放行（worker + round 0）', async () => {
  const boardPg = { appendEvent: async () => ({ acked: true }), createTask: async () => ({ id: 'T9', deduped: false }) };
  const r = await ensureDispatchTicket(boardPg, { task: { id: 'T9', title: 'x', assignee: 'worker' }, round: 0 });
  assert.equal(r.id, 'T9');
});
