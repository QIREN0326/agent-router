// C1 租约心跳/过期回收/幂等占位/stop_unverified 禁重试（M3⑦）。
// 验收口径（spec M3）：租约过期回收 e2e（心跳停→过期→回收→幂等键防重派）+ stop_unverified 断言不重试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeaseManager, leaseMode } from './lease.mjs';

test('租约生命周期：占位 → 心跳续期 → 心跳停 → 过期回收', () => {
  let nowMs = 1_000_000;
  const leases = createLeaseManager({ ttlMs: 60_000, clock: () => new Date(nowMs) });
  const got = leases.acquire('T1', 'run-a', { idempotencyKey: 'k-1' });
  assert.equal(got.ok, true);

  assert.equal(leases.acquire('T1', 'run-b').ok, false, '在租占位：后到者 LEASE_HELD');
  assert.equal(leases.acquire('T1', 'run-b').code, 'LEASE_HELD');

  nowMs += 30_000;
  assert.equal(leases.heartbeat('T1', 'run-a').ok, true, '心跳续期');
  assert.deepEqual(leases.reapExpired(), [], '续期后不回收');

  nowMs += 61_000; // 心跳停：超过 TTL
  const reaped = leases.reapExpired();
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].task_id, 'T1');
  assert.equal(leases.leaseOf('T1'), null, '回收后无租');
  assert.equal(leases.acquire('T1', 'run-b').ok, true, '回收后新 run 可占位');
});

test('幂等键防重派：同 key 二次 acquire = IDEMPOTENCY_DUPLICATE 不双花', () => {
  const leases = createLeaseManager({ clock: () => new Date(1_000_000) });
  assert.equal(leases.acquire('T1', 'run-a', { idempotencyKey: 'k-9' }).ok, true);
  const again = leases.acquire('T1', 'run-a', { idempotencyKey: 'k-9' });
  assert.equal(again.ok, true);
  assert.equal(again.deduped, true, '同 key 重放 = 幂等覆盖');
  const cross = leases.acquire('T2', 'run-c', { idempotencyKey: 'k-9' });
  assert.equal(cross.ok, false, '同 key 换任务 = 重复派发拦截');
  assert.equal(cross.code, 'IDEMPOTENCY_DUPLICATE');
});

test('stop_unverified 禁重试：回收后 no_retry 标记 + canRedispatch 拒绝', () => {
  let nowMs = 2_000_000;
  const leases = createLeaseManager({ ttlMs: 1000, clock: () => new Date(nowMs) });
  leases.acquire('T1', 'run-a', { stopUnverified: true });
  nowMs += 2000;
  const reaped = leases.reapExpired();
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].no_retry, true, 'stop_unverified 租约回收带禁重试标记');
  assert.equal(leases.canRedispatch('T1', 'run-a').ok, true, '租约已释放（由调度侧凭 no_retry 拒绝重派）');
  // 在租形态：stop_unverified 的 run 直接拒绝重派
  leases.acquire('T2', 'run-x', { stopUnverified: true });
  assert.equal(leases.canRedispatch('T2', 'run-x').ok, false);
  assert.match(leases.canRedispatch('T2', 'run-x').reason, /禁重试/);
});

test('ROUTER_LEASE=off fail-safe：过期只告警不回收（回滚总表口径）', () => {
  let nowMs = 3_000_000;
  assert.equal(leaseMode({}), 'on');
  assert.equal(leaseMode({ ROUTER_LEASE: 'off' }), 'off');
  assert.throws(() => leaseMode({ ROUTER_LEASE: 'bogus' }), /只能是 on 或 off/);
  const leases = createLeaseManager({ ttlMs: 1000, clock: () => new Date(nowMs), mode: 'off' });
  leases.acquire('T1', 'run-a');
  nowMs += 2000;
  assert.deepEqual(leases.reapExpired(), [], 'off：不回收');
  assert.equal(leases.alerts().length, 1, 'off：只告警');
  assert.ok(leases.leaseOf('T1'), '租仍在（fail-safe 不清状态）');
});
