// P2 唤醒三态 + 延迟队列 + 四层公平（M3⑥）。
// 验收口径（spec M3）：三态矩阵（合并/延迟到期/放行）；四层公平序列用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideWakeAdmission, createWakeQueue, mergeByIdempotencyKey } from './wakeup.mjs';

test('三态矩阵：coalesce / defer / proceed 各命中（上游判定表逐分支）', () => {
  // proceed：无活跃执行占锁
  assert.equal(decideWakeAdmission({ availableActiveExecutionRunPresent: false }).kind, 'proceed');
  // coalesce：同执行代理 + 活跃 run 可吸收 + 非 followup 边界 + 允许合并 + 同 actor
  assert.equal(decideWakeAdmission({
    isSameExecutionAgent: true, availableActiveExecutionRunPresent: true,
    shouldDeferFollowupWake: false, shouldQueueFollowupForRunningWake: false,
    allowRunCoalescing: true, sameDurableActor: true
  }).kind, 'coalesce');
  // defer：有活跃 run 但不满足合并条件
  assert.equal(decideWakeAdmission({
    isSameExecutionAgent: false, availableActiveExecutionRunPresent: true
  }).kind, 'defer');
  // 边界：allowRunCoalescing=false 显式关闭合并 → defer
  assert.equal(decideWakeAdmission({
    isSameExecutionAgent: true, availableActiveExecutionRunPresent: true, allowRunCoalescing: false
  }).kind, 'defer');
  // 边界：shouldDeferFollowupWake → defer（需新 run 边界）
  assert.equal(decideWakeAdmission({
    isSameExecutionAgent: true, availableActiveExecutionRunPresent: true, shouldDeferFollowupWake: true
  }).kind, 'defer');
});

test('延迟队列：defer 未到期不晋升，到期后可晋升（per-issue dueAt）', () => {
  let nowMs = Date.parse('2026-11-29T00:00:00Z');
  const q = createWakeQueue({ clock: () => new Date(nowMs) });
  const r = q.enqueue({ issueId: 'I1', wakeId: 'w1', agent: 'dev', delayMs: 60_000 });
  assert.equal(r.kind, 'defer');
  assert.equal(q.promote('I1'), null, '未到期不晋升');
  nowMs += 61_000;
  const picked = q.promote('I1');
  assert.equal(picked.wake_id, 'w1', '到期晋升');
  assert.equal(q.size('I1'), 0);
});

test('coalesce 合并：同 issue 同 agent 同 due 的唤醒合账（wakeIds 去重）', () => {
  const q = createWakeQueue({ clock: () => new Date('2026-11-29T00:00:00Z') });
  q.enqueue({ issueId: 'I2', wakeId: 'w1', agent: 'dev' });
  const r2 = q.enqueue({ issueId: 'I2', wakeId: 'w2', agent: 'dev' });
  assert.equal(r2.kind, 'coalesce');
  assert.equal(r2.into, 'w1');
  assert.equal(q.size('I2'), 1, '合并不新增行');
  const picked = q.promote('I2');
  assert.deepEqual(picked.wake_ids, ['w1', 'w2'], '合账保留两个来源');
});

test('四层公平序列：L1 per-issue FIFO → L2 跨 issue 轮转 → L3 优先级 → L4 老化兜底', () => {
  const t = s => new Date(`2026-11-29T00:00:${s}Z`).toISOString();
  const q = createWakeQueue({ clock: () => new Date(t('30')) });
  // I-a 两条（FIL: a1 先于 a2），I-b 一条，I-c 一条且优先级高
  q.enqueue({ issueId: 'I-a', wakeId: 'a1', agent: 'x', requestedAt: t('00') });
  q.enqueue({ issueId: 'I-a', wakeId: 'a2', agent: 'y', requestedAt: t('01') });
  q.enqueue({ issueId: 'I-b', wakeId: 'b1', agent: 'x', requestedAt: t('02') });
  q.enqueue({ issueId: 'I-c', wakeId: 'c1', agent: 'x', requestedAt: t('03'), priority: 1 });
  const order = q.fairOrder(t('30')).map(w => w.wake_id);
  // L2 轮转首轮每 issue 1 条：c1（L3 高优先）→ a1（L4 最老）→ b1；次轮 a2
  assert.deepEqual(order, ['c1', 'a1', 'b1', 'a2']);
});

test('幂等键合并：同 key 不双派（与 C1 租约共用语义）', () => {
  const seen = new Set();
  assert.equal(mergeByIdempotencyKey(seen, 'k1').dispatch, true);
  assert.equal(mergeByIdempotencyKey(seen, 'k1').dispatch, false);
  assert.equal(mergeByIdempotencyKey(seen, null).dispatch, true, '无 key 不拦截');
});
