// R1 · 注册表 v2 单测：字段契约 / 13 行策略 / fallback / 可用性注入 / 退役（零 Hermes）
// M1 变更：席位 kind 由 herdr-pane 改为 local-cli；健康度只认注入的可用性集合，模块本身不发起外部探测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { REGISTRY_V2, STRATEGY_ROUTES, registrySnapshot, resolveSeat, healthcheckSeat, matchStrategy } from '../core/provider-registry-v2.mjs';

test('注册表 v2 行契约：5 本地席各带 kind/command/capability_flags/healthcheck/fallback_order', () => {
  const snap = registrySnapshot();
  assert.equal(snap.seats.length, 5);
  for (const s of snap.seats) {
    assert.equal(s.kind, 'local-cli');
    assert.match(s.command, /<prompt>/);
    assert.equal(/herdr/i.test(s.command), false, 'command 模板不得再引用 herdr 席位');
    assert.ok(Array.isArray(s.capability_flags) && s.capability_flags.length);
    assert.equal(s.healthcheck.kind, 'local-cli');
    assert.ok(Array.isArray(s.fallback_order) && s.fallback_order.length);
  }
  assert.deepEqual(snap.retired_kinds, ['herdr-pane']);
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

test('fallback：首座不在可用集合 → 次座命中一次（skipped 留证）', () => {
  const r = resolveSeat('opencode', { available: ['kilo'], intent: 'code' });
  assert.equal(r.seat, 'kilo');
  assert.equal(r.fallback, true);
  assert.equal(r.fallbackFrom, 'opencode');
  assert.deepEqual(r.skipped, [{ seat: 'opencode', reason: 'not-available' }]);
});

test('未探测不虚构健康度：available 缺省 → 一律可用（reason=unprobed）', () => {
  assert.equal(healthcheckSeat('opencode').ok, true);
  assert.equal(healthcheckSeat('opencode').reason, 'unprobed');
  assert.equal(resolveSeat('opencode').seat, 'opencode');
  assert.equal(resolveSeat('opencode').fallback, false);
});

test('可用性注入：每次解析都用本次注入的集合，不缓存（无 pane 快照可漂移）', () => {
  const before = resolveSeat('kilo', { available: ['kilo'] });
  const after = resolveSeat('kilo', { available: [] });
  assert.equal(before.seat, 'kilo');
  assert.equal(after.seat, null);
  assert.equal(after.error, 'no-healthy-seat');
  // 探针不落盘、不 inflight：两次解析互不影响
  assert.equal(resolveSeat('kilo', { available: ['kilo'] }).seat, 'kilo');
});

test('全席不可用：显式 error，不虚构命中', () => {
  const r = resolveSeat('opencode', { available: [] });
  assert.equal(r.seat, null);
  assert.equal(r.error, 'no-healthy-seat');
  assert.ok(r.skipped.length >= 2);
  // 未知席位：显式 unknown-seat，不被当成可用
  assert.equal(healthcheckSeat('ghost-seat').ok, false);
  assert.equal(healthcheckSeat('ghost-seat').reason, 'unknown-seat');
});

test('退役：注册表模块不再 import lib/herdr.mjs（零 Hermes 静态断言）', () => {
  const src = fs.readFileSync(new URL('../core/provider-registry-v2.mjs', import.meta.url), 'utf8');
  assert.equal(/from\s+'\.\.\/lib\/herdr\.mjs'/.test(src), false, '不得 import herdr 适配器');
  assert.equal(/parseAgentList/.test(src), false, '不得再解析 herdr agent list');
  assert.equal(Object.values(REGISTRY_V2.seats).some(s => s.kind === 'herdr-pane'), false);
});
