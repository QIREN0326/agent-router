// R4 Claims 9 态主干单测（M2⑥）。
// 验收口径（spec M2）：状态转移图测试（非法转移=拒绝）；宽限期内不回收、超期回收各 1 例；75% 进度保护 1 例。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAIM9_STATES, GRACE_MS, MIN_PROGRESS_TO_PROTECT,
  createClaim, transition, heartbeat, canSteal, reclaimable, contestSteal, resolveContest, hlcNext, toClaims5
} from './claims9.mjs';

test('9 态与转移图：合法转移通过，非法转移=拒绝（带原因，不抛异常）', () => {
  assert.equal(CLAIM9_STATES.length, 9);
  assert.deepEqual(CLAIM9_STATES, ['active', 'pending_handoff', 'in_review', 'completed', 'released', 'expired', 'paused', 'blocked', 'stealable']);
  const claim = createClaim({ issueId: 'I1', claimantId: 'dev', now: 1000 });
  assert.equal(claim.status, 'active');
  assert.equal(claim.contest_info, null, 'contest 字段 schema 预留（本阶不接逻辑）');
  assert.ok(claim.hlc, 'HLC 字段 schema 预留');

  const okMove = transition(claim, 'paused', 2000);
  assert.equal(okMove.ok, true);
  assert.equal(okMove.claim.status, 'paused');

  const illegal = transition(okMove.claim, 'in_review', 3000); // paused→in_review 不在转移表
  assert.equal(illegal.ok, false);
  assert.equal(illegal.reason, 'ILLEGAL_TRANSITION');
  assert.equal(illegal.from, 'paused');

  const unknown = transition(claim, 'zombie', 2000);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'UNKNOWN_STATE');

  // 终态不可逆
  const done = transition(claim, 'completed', 2000);
  assert.equal(done.ok, true);
  assert.equal(transition(done.claim, 'active', 3000).ok, false, 'completed 是终态');
});

test('宽限期：10 分钟内不回收（GRACE_NOT_ENDED），超期可回收', () => {
  const now = 1_000_000;
  const claim = createClaim({ issueId: 'I2', claimantId: 'dev', now });
  assert.equal(GRACE_MS, 10 * 60 * 1000, '宽限 = 10min（R4 口径）');
  const early = reclaimable(claim, now + GRACE_MS - 1);
  assert.equal(early.ok, false);
  assert.equal(early.code, 'GRACE_NOT_ENDED');
  const late = reclaimable(claim, now + GRACE_MS);
  assert.equal(late.ok, true, '宽限期外可回收');

  // 心跳续期重新起算宽限
  const beat = heartbeat(claim, now + 30_000);
  assert.equal(reclaimable(beat, now + GRACE_MS - 1).code, 'GRACE_NOT_ENDED', '心跳后宽限重新起算');
});

test('进度保护：progress ≥ 75% 不可 steal（PROGRESS_PROTECTED）', () => {
  const now = 2_000_000;
  assert.equal(MIN_PROGRESS_TO_PROTECT, 75);
  const claim = { ...createClaim({ issueId: 'I3', claimantId: 'dev', now }), progress: 75, stealable_at: now - 1 };
  const res = canSteal(claim, now);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'PROGRESS_PROTECTED');
  const lowProgress = { ...claim, progress: 74 };
  assert.equal(canSteal(lowProgress, now).ok, true, '74% 不触发保护（宽限已过）');
});

test('contest 预留：未决 contest 阻断 steal（CONTEST_PENDING），决出后放行', () => {
  const now = 3_000_000;
  let claim = createClaim({ issueId: 'I4', claimantId: 'dev', now });
  claim = { ...claim, stealable_at: now - 1 };
  claim = contestSteal(claim, 'qa', 'work disputed', now);
  assert.equal(claim.contest_info.resolution, null);
  assert.equal(canSteal(claim, now).code, 'CONTEST_PENDING');
  claim = resolveContest(claim, 'dev', 'keep original', now + 1);
  assert.equal(canSteal(claim, now + 2).ok, true);
});

test('HLC 单机退化：wall 不前进时计数递增保单调；9 态 → 5 态投影只读', () => {
  const a = hlcNext(null, 100);
  const b = hlcNext(a, 50); // wall 回拨
  assert.ok(b.wall === 100 && b.counter === 1, '回拨时 counter 递增');
  const c = hlcNext(b, 200);
  assert.ok(c.wall === 200 && c.counter === 0);
  assert.equal(toClaims5('active'), 'CLAIMED');
  assert.equal(toClaims5('stealable'), 'STEALABLE');
  assert.equal(toClaims5('expired'), 'UNCLAIMED');
});
