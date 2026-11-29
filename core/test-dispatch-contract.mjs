// C5 · 派单 prompt 契约模板单测（M1 五点之一）。
// 验收口径（spec §3.2 C5）：模板字段静态检查（必填槽齐全）；一次影子派单按模板生成成功。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderDispatchPrompt, checkDispatchPrompt, REQUIRED_SLOTS, RESERVED_SLOTS, ALL_SLOTS } from './dispatch-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, '..', 'alma', 'skills', 'dispatch-contract', 'templates', 'dispatch-prompt.md');

const fields = {
  task_id: 'T7',
  goal: '把调度器的就绪判定迁到 plan-weave 依赖图',
  context: '相关文件：core/scheduler.mjs、core/plan-graph.mjs；现象：续派丢依赖',
  constraints: '不碰 dist/；不改 tools.mjs schema；不 git add -A',
  deliverable: '一个可 revert 的提交 + 测试用例',
  verification: 'node --test core/test-plan-graph.mjs（退出码判标签）',
  report_format: '首行 verdict: PASS|FAIL|BLOCKED，正文附证据',
  ownership: '只提交自己改的文件；冲突先停手报告'
};

test('C5 · 按模板生成成功：必填槽齐全，预留槽在册', () => {
  const text = renderDispatchPrompt(fields);
  const res = checkDispatchPrompt(text);
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  for (const slot of ALL_SLOTS) assert.ok(text.includes(`## ${slot.heading}`), `missing heading ${slot.heading}`);
  // 预留槽为空时也要留在文本里（C3/R3 后续回填）
  assert.ok(text.includes('(预留位，本轮为空)'));
});

test('C5 · 缺必填槽 → 渲染直接拒绝（不给执行体半份契约）', () => {
  const broken = { ...fields };
  delete broken.verification;
  assert.throws(() => renderDispatchPrompt(broken), /missing required slot\(s\): verification/);
});

test('C5 · 静态检查抓三类缺陷：缺槽 / 空槽 / 缺 verdict 契约', () => {
  const text = renderDispatchPrompt(fields);
  const noGoal = text.replace(/## 目标\n[^\n]*\n/, '');
  assert.equal(checkDispatchPrompt(noGoal).ok, false);
  assert.ok(checkDispatchPrompt(noGoal).problems.some(p => p.includes('goal')));

  const emptyGoal = text.replace(/## 目标\n[^\n]*\n/, '## 目标\n\n');
  assert.equal(checkDispatchPrompt(emptyGoal).ok, false);
  assert.ok(checkDispatchPrompt(emptyGoal).problems.some(p => p.includes('empty slot: goal')));

  const noVerdict = text.replace(/verdict:\s*PASS\|FAIL\|BLOCKED/, '随便写');
  assert.equal(checkDispatchPrompt(noVerdict).ok, false);
  assert.ok(checkDispatchPrompt(noVerdict).problems.some(p => p.includes('verdict')));
});

test('C5 · skill 模板镜像与槽位清单不漂移（同一套槽位）', () => {
  const template = fs.readFileSync(TEMPLATE, 'utf8');
  for (const slot of ALL_SLOTS) {
    assert.ok(template.includes(slot.key), `template missing slot key: ${slot.key}`);
    assert.ok(template.includes(slot.heading), `template missing heading: ${slot.heading}`);
  }
  assert.equal(REQUIRED_SLOTS.length, 8);
  assert.equal(RESERVED_SLOTS.length, 2);
});
