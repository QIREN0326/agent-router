// R1 · verified 回路单测（M1 五点之一）。
// 验收口径（spec §3.4 R1）：exit0→verified、非 0→taint、缺证据→unknown 三例；
//   门禁断言 taint/unknown 写入被拒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { labelFromEvidence, labelFromExit, memoryWriteGate, TAINTS } from './verified-loop.mjs';

test('R1 · exit 0 → verified（只看退出码，不看措辞）', () => {
  const r = labelFromExit(0);
  assert.equal(r.label, 'verified');
  assert.equal(r.trainable, true);
  assert.equal(r.reason, 'verifier-exit-0');
  // 模型嘴上说「全部通过」但没有退出码 = 不算
  assert.equal(labelFromEvidence({ verifier: 'node --test' }).label, 'unknown');
});

test('R1 · 非 0 → taint（失败也落账，但永不回灌）', () => {
  const r = labelFromExit(1);
  assert.equal(r.label, 'taint');
  assert.equal(r.trainable, false);
  assert.equal(r.reason, 'verifier-exit-1');
  assert.equal(labelFromExit(127).label, 'taint');
});

test('R1 · 缺证据 → unknown（没有 verifier 命令或没有退出码）', () => {
  assert.equal(labelFromEvidence({ exitCode: 0 }).reason, 'no-verifier-evidence');
  assert.equal(labelFromEvidence({ verifier: 'npm test' }).reason, 'no-exit-code');
  assert.equal(labelFromEvidence({}).label, 'unknown');
  assert.equal(labelFromEvidence({}).trainable, false);
});

test('R1 · taint 信号：退出码 0 但改测试/改验证器/收窄范围 → 记账但不回灌', () => {
  for (const taint of TAINTS) {
    const r = labelFromExit(0, { taints: [taint] });
    assert.equal(r.label, 'verified');
    assert.equal(r.trainable, false);
    assert.deepEqual(r.taints, [taint]);
  }
  // 未知 taint 名不认（不虚构信号）
  assert.deepEqual(labelFromExit(0, { taints: ['made-up'] }).taints, []);
});

test('R1 · 回灌门禁 fail-closed：taint / unknown 写入被拒，verified 放行', () => {
  assert.equal(memoryWriteGate('verified').ok, true);
  const taint = memoryWriteGate(labelFromExit(2));
  assert.equal(taint.ok, false);
  assert.match(taint.error, /only|只有/);
  const unknown = memoryWriteGate('unknown');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'unknown-never-fed-back');
  // 带 taint 的 verified 记录也不放行
  assert.equal(memoryWriteGate(labelFromExit(0, { taints: ['edited-tests'] })).ok, false);
  // warn 档只降级留痕（降级状态须落 ledger）
  const warn = memoryWriteGate('taint', { mode: 'warn' });
  assert.equal(warn.ok, true);
  assert.equal(warn.degraded, true);
});
