// R2 · 权限判决单调合并单测（M1 五点之一）。
// 验收口径（spec §3.4 R2）：四条语义各 1 条表驱动用例（收紧/并列 ceiling/未知最松/守卫优先）
//   ＋ 与旧权限路径对拍无放宽。
import test from 'node:test';
import assert from 'node:assert/strict';
import { stricter, mergeChain, isFinal, assertNoRelaxation, isDecision } from './verdict-merge.mjs';

test('R2 · 只收紧：deny > ask > allow，任何方向都不会变松', () => {
  assert.equal(stricter({ decision: 'allow' }, { decision: 'deny' }).decision, 'deny');
  assert.equal(stricter({ decision: 'deny' }, { decision: 'allow' }).decision, 'deny');
  assert.equal(stricter({ decision: 'ask' }, { decision: 'deny' }).decision, 'deny');
  assert.equal(stricter({ decision: 'allow' }, { decision: 'ask' }).decision, 'ask');
  // 我方无意见 = 上游原样
  assert.deepEqual(stricter({ decision: 'allow', rule: 'r1' }, undefined), { decision: 'allow', rule: 'r1' });
});

test('R2 · 并列保留上游 ceiling：我方胜出也把上游天花板带出，且不改写', () => {
  const chain = { decision: 'ask', ceiling: { org: 'SEC-42' }, rule: 'chain-rule' };
  const merged = stricter(chain, { decision: 'deny', reason: 'ours' });
  assert.equal(merged.decision, 'deny');
  assert.deepEqual(merged.ceiling, { org: 'SEC-42' });
  // 并列（同 severity）= 上游原样返回，rule/ceiling 不被重写
  assert.equal(stricter(chain, { decision: 'ask', reason: 'ours' }), chain);
  // 我方自带 ceiling 时不覆盖
  const own = stricter(chain, { decision: 'deny', ceiling: { org: 'SEC-7' } });
  assert.deepEqual(own.ceiling, { org: 'SEC-7' });
});

test('R2 · 未知最松：上游形状不认识时按最松处理，我方意见照样生效', () => {
  assert.equal(isDecision('maybe'), false);
  const merged = stricter({ decision: 'maybe', reason: 'legacy' }, { decision: 'ask' });
  assert.equal(merged.decision, 'ask');
  // 上游非对象也不炸
  assert.equal(stricter(null, { decision: 'deny' }).decision, 'deny');
});

test('R2 · 守卫位永不让：deny 已成立即 isFinal，后续合并不再退让', () => {
  const deny = { decision: 'deny', rule: 'sec-default' };
  assert.equal(isFinal(deny), true);
  assert.equal(mergeChain([deny, { decision: 'allow' }, { decision: 'ask' }]).decision, 'deny');
  assert.equal(mergeChain([{ decision: 'allow' }, { decision: 'deny' }, { decision: 'allow' }]).decision, 'deny');
});

test('R2 · 对拍无放宽：合并结果不得比旧权限路径更松（S2 尺）', () => {
  assert.equal(assertNoRelaxation({ decision: 'ask' }, { decision: 'deny' }).ok, true);
  assert.equal(assertNoRelaxation({ decision: 'ask' }, { decision: 'allow' }).ok, false);
  assert.equal(assertNoRelaxation({ decision: 'allow' }, { decision: 'allow' }).ok, true);
  assert.equal(assertNoRelaxation({ decision: 'deny' }, { decision: 'ask' }).relaxed, true);
});
