// OWNER: FACTORY
// R2 并发内核单测（10 条）：wake 合并/上限/联动 · 双锁 · 半释放守卫 · 终态 · fencing · 清扫 · 审计三查。
// 只依赖内存适配器（不连库），保证全量回归可离线跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  ClaimCoordinator, MemoryClaimAdapter, WakeQueue, auditClaims,
  HalfReleaseError, ClaimLostError, TERMINAL_OUTCOMES
} from './concurrency.mjs';

const mk = (n = 3, opts = {}) => {
  const adapter = new MemoryClaimAdapter();
  for (let i = 0; i < n; i++) adapter.addTask({ title: `t${i + 1}`, assignee: 'kilo' });
  return adapter;
};

test('wake：同 taskId 去重合并，保留最新 payload 与 merges 计数', () => {
  const w = new WakeQueue();
  w.push('T1', { reason: 'a', payload: { v: 1 } });
  w.push('T1', { reason: 'b', payload: { v: 2 } });
  w.push('T1', { reason: 'c', payload: { v: 3 } });
  assert.equal(w.size, 1);
  const [item] = w.takeWakes();
  assert.deepEqual(item.reasons, ['a', 'b', 'c']);
  assert.equal(item.merges, 2);
  assert.deepEqual(item.payload, { v: 3 });
  assert.deepEqual(w.stats, { pushed: 3, merged: 2, drained: 1, dropped: 0 });
  assert.equal(w.size, 0);
});

test('wake：上限淘汰最旧条目并显式计数', () => {
  const w = new WakeQueue({ maxEntries: 2 });
  w.push('T1'); w.push('T2'); w.push('T3');
  assert.equal(w.size, 2);
  assert.equal(w.stats.dropped, 1);
  assert.deepEqual(w.takeWakes().map(i => i.taskId), ['T2', 'T3']);
});

test('wake：attachBoard 联动任务板事件', () => {
  const board = new EventEmitter();
  const w = new WakeQueue();
  const coord = new ClaimCoordinator({ adapter: mk(1), runId: 'r1', wake: w }).attachBoard(board);
  const task = { id: 'T1', status: 'pending' };
  board.emit('task:created', task);
  board.emit('task:updated', { id: 'T1', status: 'in_progress' }, 'pending');
  assert.equal(w.size, 1);
  assert.equal(w.peek()[0].merges, 1);
  assert.equal(coord.board, board);
});

test('认领：双锁由同一次代写完成，且同一任务不可被第二个 run 认领', async () => {
  const adapter = mk(1);
  const a = new ClaimCoordinator({ adapter, runId: 'runA' });
  const b = new ClaimCoordinator({ adapter, runId: 'runB' });
  const t1 = await a.claimNext();
  assert.equal(t1.checkout_run_id, 'runA');
  assert.equal(t1.execution_run_id, 'runA');
  assert.equal(t1.claim_state, 'CLAIMED');
  assert.equal(await b.claimNext(), null);
  assert.equal(await b.claim(t1.id), null);
  const [row] = await adapter.listClaims();
  assert.equal(row.checkout_run_id, row.execution_run_id);
});

test('认领：10 并发 × 20 任务零双领（每任务仅 1 个 run）', async () => {
  const adapter = mk(20);
  const owners = new Map();
  await Promise.all(Array.from({ length: 10 }, async (_, i) => {
    const coord = new ClaimCoordinator({ adapter, runId: `w${i}` });
    for (;;) {
      const t = await coord.claimNext();
      if (!t) break;
      assert.ok(!owners.has(t.id), `${t.id} 被双领`);
      owners.set(t.id, `w${i}`);
      await coord.finalize(t.id, { status: 'done' });
    }
  }));
  assert.equal(owners.size, 20);
  const rows = await adapter.listClaims();
  assert.equal(rows.filter(r => r.claim_state === 'COMPLETED').length, 20);
  assert.ok(auditClaims(rows).ok);
});

test('终态：半释放被接口层拒绝（非 done/handed_off → HalfReleaseError 且行不变）', async () => {
  const adapter = mk(1);
  const coord = new ClaimCoordinator({ adapter, runId: 'r1' });
  const t = await coord.claimNext();
  for (const bad of ['stalled', 'pending', 'CLAIMED', 'done ']) {
    await assert.rejects(() => coord.finalize(t.id, { status: bad }), HalfReleaseError);
  }
  const [row] = await adapter.listClaims();
  assert.equal(row.claim_state, 'CLAIMED');
  assert.equal(row.execution_run_id, 'r1');
  assert.deepEqual(TERMINAL_OUTCOMES, ['done', 'handed_off']);
});

test('终态：handed_off → HANDED_OFF，双锁同一条 UPDATE 清空', async () => {
  const adapter = mk(1);
  const coord = new ClaimCoordinator({ adapter, runId: 'r1' });
  const t = await coord.claimNext();
  const fin = await coord.finalize(t.id, { status: 'handed_off', result: 'to:r2' });
  assert.equal(fin.claim_state, 'HANDED_OFF');
  assert.equal(fin.status, 'done');
  assert.equal(fin.checkout_run_id, null);
  assert.equal(fin.execution_run_id, null);
  assert.equal(fin.result, 'to:r2');
});

test('fencing：被换手后旧 owner 写终态 → ClaimLostError，新 owner 成功', async () => {
  const adapter = mk(1);
  const a = new ClaimCoordinator({ adapter, runId: 'runA', leaseSeconds: 0 });
  const b = new ClaimCoordinator({ adapter, runId: 'runB' });
  const t = await a.claimNext();
  await a.sweepExpired();
  const t2 = await b.claimNext();
  assert.equal(t2.id, t.id);
  assert.equal(t2.execution_run_id, 'runB');
  await assert.rejects(() => a.finalize(t.id, { status: 'done' }), ClaimLostError);
  const fin = await b.finalize(t.id, { status: 'done', result: 'b' });
  assert.equal(fin.claim_state, 'COMPLETED');
});

test('清扫：仅过期 CLAIMED 转 STEALABLE 并可再认领；未过期不可窃取', async () => {
  const adapter = mk(2);
  const short = new ClaimCoordinator({ adapter, runId: 'short', leaseSeconds: 0 });
  const long = new ClaimCoordinator({ adapter, runId: 'long', leaseSeconds: 300 });
  const t1 = await short.claimNext();
  const t2 = await long.claimNext();
  const swept = await long.sweepExpired();
  assert.deepEqual(swept.map(r => r.id), [t1.id]);
  assert.equal(swept[0].claim_state, 'STEALABLE');
  const still = (await adapter.listClaims()).find(r => r.id === t2.id);
  assert.equal(still.claim_state, 'CLAIMED');
  assert.equal(still.execution_run_id, 'long');
  const re = await new ClaimCoordinator({ adapter, runId: 'third' }).claimNext();
  assert.equal(re.id, t1.id);
});

test('审计三查：干净库 ok；悬空 CLAIMED / 双锁不一致 / 终态错配分别命中', async () => {
  const adapter = mk(3);
  const coord = new ClaimCoordinator({ adapter, runId: 'r1' });
  const t = await coord.claimNext();
  await coord.finalize(t.id, { status: 'done' });
  const clean = await adapter.listClaims();
  const okAudit = auditClaims(clean);
  assert.equal(okAudit.ok, true);
  assert.deepEqual([okAudit.danglingClaimed, okAudit.brokenLocks, okAudit.terminalMismatch], [[], [], []]);

  const bad = [
    { id: 'T9', status: 'done', claim_state: 'CLAIMED', checkout_run_id: 'x', execution_run_id: 'x' },
    { id: 'T10', status: 'in_progress', claim_state: 'CLAIMED', checkout_run_id: 'x', execution_run_id: 'y' },
    { id: 'T11', status: 'done', claim_state: 'UNCLAIMED', checkout_run_id: null, execution_run_id: null },
    { id: 'T12', status: 'in_progress', claim_state: 'COMPLETED', checkout_run_id: null, execution_run_id: null }
  ];
  const a = auditClaims(bad);
  assert.equal(a.ok, false);
  assert.deepEqual(a.danglingClaimed.map(r => r.id), ['T9']);
  assert.deepEqual(a.brokenLocks.map(r => r.id), ['T10']);
  assert.deepEqual(a.terminalMismatch.map(r => r.id), ['T9', 'T11', 'T12']);
});
