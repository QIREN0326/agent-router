// R1 · 注册表 v2 单测：字段契约 / 13 行策略 / fallback / 忙席跳过 / pane 漂移重解析
import test from 'node:test';
import assert from 'node:assert/strict';
import { REGISTRY_V2, STRATEGY_ROUTES, registrySnapshot, resolveSeat, healthcheckSeat, matchStrategy } from '../core/provider-registry-v2.mjs';

const live = agents => agents.map(([agent, paneId, status = 'idle', focused = false]) => ({
  agent, paneId, agentStatus: status, focused, line: agent
}));

test('注册表 v2 行契约：5 本地席各带 kind/command/capability_flags/healthcheck/fallback_order', () => {
  const snap = registrySnapshot();
  assert.equal(snap.seats.length, 5);
  for (const s of snap.seats) {
    assert.equal(s.kind, 'herdr-pane');
    assert.match(s.command, /herdr agent prompt/);
    assert.ok(Array.isArray(s.capability_flags) && s.capability_flags.length);
    assert.equal(s.healthcheck.kind, 'agent-list');
    assert.ok(Array.isArray(s.fallback_order) && s.fallback_order.length);
  }
});

test('战略路由 13 行：本地 5 行启用、外部 8 行占位禁用', () => {
  assert.equal(STRATEGY_ROUTES.length, 13);
  assert.equal(STRATEGY_ROUTES.filter(r => r.enabled).length, 5);
  assert.equal(STRATEGY_ROUTES.filter(r => r.external).length, 8);
  assert.ok(STRATEGY_ROUTES.filter(r => r.external).every(r => r.enabled === false));
  assert.equal(matchStrategy('帮我重构这段代码').id, 'local-code');
  assert.equal(matchStrategy('画个页面').id, 'local-page');
  assert.equal(matchStrategy('随便聊聊').id, 'local-default');
});

test('fallback：首座缺席 → 次座命中一次（skipped 留证）', () => {
  const r = resolveSeat('opencode', { live: live([['kilo', 'w1:pBV']]), intent: 'code' });
  assert.equal(r.seat, 'kilo');
  assert.equal(r.paneId, 'w1:pBV');
  assert.equal(r.fallback, true);
  assert.equal(r.fallbackFrom, 'opencode');
  assert.deepEqual(r.skipped, [{ seat: 'opencode', reason: 'no-pane' }]);
});

test('忙席跳过：working 的 pane 不接单，健康度返回 busy-or-focused', () => {
  assert.equal(healthcheckSeat('opencode', { live: live([['opencode', 'w1:pBN', 'working']]) }).ok, false);
  const r = resolveSeat('opencode', { live: live([['opencode', 'w1:pBN', 'working'], ['kilo', 'w1:pBV']]) });
  assert.equal(r.seat, 'kilo');
  assert.equal(r.fallback, true);
});

test('pane 漂移：解析器不缓存 pane_id，每轮从 live 现查命中新席位', () => {
  const before = resolveSeat('kilo', { live: live([['kilo', 'w1:pBV']]) });
  const after = resolveSeat('kilo', { live: live([['kilo', 'w1:pZZ']]) });
  assert.equal(before.paneId, 'w1:pBV');
  assert.equal(after.paneId, 'w1:pZZ');
  assert.equal(after.fallback, false);
});

test('全席不可用：显式 error，不虚构命中', () => {
  const r = resolveSeat('opencode', { live: [] });
  assert.equal(r.seat, null);
  assert.equal(r.error, 'no-healthy-seat');
  assert.ok(r.skipped.length >= 2);
  assert.equal(REGISTRY_V2.version, 2);
});
