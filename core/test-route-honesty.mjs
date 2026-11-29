// R3 · 路由诚实层单测（M1 五点之一）。
// 验收口径（spec §3.4 R3）：matched 两态 + 三原因枚举覆盖；中文样本表分词命中/miss 各 ≥1；note 非空断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeHonest, assertHonest, NO_MATCH_REASONS, MATCH_REASON, MATCH_CONFIDENCE, NO_MATCH_CONFIDENCE } from './route-honesty.mjs';

test('R3 · matched:true —— 英文与中文各命中一次，note 说明命中词', () => {
  const en = routeHonest('please refactor the scheduler module');
  assert.equal(en.matched, true);
  assert.equal(en.seat, 'code');
  assert.equal(en.reason, MATCH_REASON);
  assert.ok(en.tokens.includes('refactor'));
  assert.match(en.note, /refactor/);

  const zh = routeHonest('把调度器重构一下并补单测');
  assert.equal(zh.matched, true);
  assert.equal(zh.seat, 'code');
  assert.ok(zh.tokens.includes('重构'));
  assert.equal(zh.confidence, MATCH_CONFIDENCE);
});

test('R3 · matched:false 三原因枚举全覆盖（每条 note 非空，置信度低于真命中）', () => {
  const cases = [
    { text: '', reason: NO_MATCH_REASONS.NO_TEXT },
    { text: '   !!! ??? ', reason: NO_MATCH_REASONS.NO_TEXT },
    { text: 'Пожалуйста помоги с этим', reason: NO_MATCH_REASONS.NON_LATIN },
    { text: '今天天气不错', reason: NO_MATCH_REASONS.NON_LATIN },
    { text: 'nothing relevant here at all', reason: NO_MATCH_REASONS.NO_MATCH }
  ];
  for (const { text, reason } of cases) {
    const r = routeHonest(text);
    assert.equal(r.matched, false, `should not match: ${text}`);
    assert.equal(r.reason, reason, `reason for: ${JSON.stringify(text)}`);
    assert.ok(typeof r.note === 'string' && r.note.trim().length > 0, 'note must be non-empty');
    assert.ok(r.confidence < MATCH_CONFIDENCE);
    assert.equal(r.confidence, NO_MATCH_CONFIDENCE);
  }
});

test('R3 · 中文分词表：命中与 miss 各 ≥1（自建表，非上游实现）', () => {
  assert.equal(routeHonest('给我画个页面截图').seat, 'page');
  assert.equal(routeHonest('帮我做一次代码审查').matched, true);
  assert.equal(routeHonest('把这段内容摘要一下').seat, 'quick');
  const miss = routeHonest('今天下午开会');
  assert.equal(miss.matched, false);
  assert.equal(miss.reason, NO_MATCH_REASONS.NON_LATIN);
});

test('R3 · 诚实三元组自检：缺 reason / 空 note / 假置信度一律判不诚实', () => {
  assert.equal(assertHonest(routeHonest('refactor it')).ok, true);
  assert.equal(assertHonest(routeHonest('今天天气不错')).ok, true);
  assert.equal(assertHonest({ matched: false, reason: 'whatever', note: 'x', confidence: 0.3, seat: 'code' }).ok, false);
  assert.equal(assertHonest({ matched: false, reason: NO_MATCH_REASONS.NO_MATCH, note: '   ', confidence: 0.3 }).ok, false);
  assert.equal(assertHonest({ matched: false, reason: NO_MATCH_REASONS.NO_MATCH, note: 'x', confidence: 0.6 }).ok, false);
  assert.equal(assertHonest({ matched: true, reason: 'keyword-match', note: 'x', confidence: 0.6, tokens: [] }).ok, false);
});
