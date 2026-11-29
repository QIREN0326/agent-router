// C2 · 计划图不变量单测（M1 五点之一）。
// 验收口径（spec §3.2 C2）：三类违规各 1 条拒绝用例；合规图 1 条放行用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateParallelReviewGraph, planGraphGate, C2_CODES } from './plan-graph.mjs';

const agents = [
  { key: 'impl-a', runtime: 'claude', role: 'worker' },
  { key: 'impl-b', runtime: 'codex', role: 'worker' },
  { key: 'rev-a', runtime: 'codex', role: 'reviewer' },
  { key: 'rev-b', runtime: 'claude', role: 'reviewer' },
  { key: 'integrator', runtime: 'claude', role: 'integrator' }
];

const compliant = () => ({
  agents,
  tasks: [
    { key: 'T1', title: '实现 A', assignee: 'impl-a', depends_on: [], workspace: 'worktree' },
    { key: 'T2', title: '实现 B', assignee: 'impl-b', depends_on: [], workspace: 'worktree' },
    { key: 'R1', title: '跨审 A', assignee: 'rev-a', depends_on: ['T1'], workspace: 'readonly' },
    { key: 'R2', title: '跨审 B', assignee: 'rev-b', depends_on: ['T2'], workspace: 'readonly' },
    { key: 'I1', title: '集成', assignee: 'integrator', depends_on: ['R1', 'R2'], workspace: 'worktree' }
  ]
});

test('C2 · 合规图放行（跨 runtime 并行 + worktree + 跨审 + Integrator）', () => {
  const res = validateParallelReviewGraph(compliant());
  assert.equal(res.ok, true);
  assert.deepEqual(res.violations, []);
  assert.equal(res.stats.parallel_invariant_applied, true);
  assert.equal(res.stats.implementation_tasks, 2);
  assert.equal(res.stats.implementation_runtimes, 2);
});

test('C2 · 违规一：并行实现缺独立 worktree → C2_NO_WORKTREE 拒绝', () => {
  const graph = compliant();
  graph.tasks[1] = { ...graph.tasks[1], workspace: 'shared' };
  const res = validateParallelReviewGraph(graph);
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, C2_CODES.NO_WORKTREE);
  assert.equal(res.violations[0].task, 'T2');
});

test('C2 · 违规二：复审与实现同 runtime（未跨审）→ C2_NO_CROSS_REVIEW 拒绝', () => {
  const graph = compliant();
  graph.tasks[2] = { ...graph.tasks[2], assignee: 'rev-b' }; // rev-b 与 impl-a 同为 claude
  const res = validateParallelReviewGraph(graph);
  assert.equal(res.ok, false);
  assert.ok(res.violations.some(v => v.code === C2_CODES.NO_CROSS_REVIEW && v.task === 'T1'));
});

test('C2 · 违规三：缺 Integrator 汇总全部复审 → C2_NO_INTEGRATOR 拒绝', () => {
  const graph = compliant();
  graph.tasks = graph.tasks.filter(t => t.key !== 'I1');
  const res = validateParallelReviewGraph(graph);
  assert.equal(res.ok, false);
  assert.ok(res.violations.some(v => v.code === C2_CODES.NO_INTEGRATOR));
});

test('C2 · 单 runtime 或单实现：并行不变量不触发，直接放行', () => {
  const res = validateParallelReviewGraph({
    agents,
    tasks: [{ key: 'T1', title: '唯一实现', assignee: 'impl-a', depends_on: [], workspace: 'shared' }]
  });
  assert.equal(res.ok, true);
  assert.equal(res.stats.parallel_invariant_applied, false);
});

test('C2 · 就绪/验收门前置：enforce 拒绝放行，warn 只降级留痕', () => {
  const graph = compliant();
  graph.tasks[0] = { ...graph.tasks[0], workspace: 'shared' };
  const enforce = planGraphGate(graph);
  assert.equal(enforce.ok, false);
  assert.match(enforce.error, /C2_NO_WORKTREE/);
  const warn = planGraphGate(graph, { mode: 'warn' });
  assert.equal(warn.ok, true);
  assert.equal(warn.degraded, true);
  assert.equal(planGraphGate(compliant()).ok, true);
});
