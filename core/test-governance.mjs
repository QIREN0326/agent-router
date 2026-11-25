// OWNER: FACTORY
// R3 治理单测（账本两档 / 双轨审批 / 预算硬停 / 中断可恢复 / 工具收口 / fail-open）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Board } from './board.mjs';
import { callTool } from './tools.mjs';
import {
  Ledger, ApprovalRegistry, BudgetBook, InterruptController, ToolGateway,
  PgGovernanceStore, governanceMode, toolClass, sanitize, PolicyViolationError
} from './governance.mjs';

const tmpBoard = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-'));
  const board = new Board(path.join(dir, 'board.json'));
  board.createTask({ title: 'gov task', spec: 'x', assignee: 'worker' }, 'manager');
  return { board, taskId: board.tasks[0].id };
};

const mkGateway = ({ mode = 'enforce', budget = 100, taskId = 'T1', costs = { dispatch: 5, bash: 2, tool: 1 } } = {}) => {
  const gateway = new ToolGateway({ mode, costs, logger: () => {} });
  gateway.openRun({ runId: 'run-1', taskId, budget });
  return gateway;
};

test('模式：默认 monitor；enforce 显式可切；非法值回落 monitor', () => {
  assert.equal(governanceMode({}), 'monitor');
  assert.equal(governanceMode({ ROUTER_GOVERNANCE_MODE: 'enforce' }), 'enforce');
  assert.equal(governanceMode({ ROUTER_GOVERNANCE_MODE: 'ENFORCE' }), 'enforce');
  assert.equal(governanceMode({ ROUTER_GOVERNANCE_MODE: 'yolo' }), 'monitor');
  assert.equal(toolClass('create_task'), 'dispatch');
  assert.equal(toolClass('bash'), 'bash');
  assert.equal(toolClass('get_task'), 'tool');
});

test('账本 monitor：无批准 token 的调用照常放行，但逐条留痕（只记不拦）', () => {
  const gw = mkGateway({ mode: 'monitor', budget: 10 });
  const v = gw.authorize({ runId: 'run-1', caller: 'worker', tool: 'bash' });
  assert.equal(v.allow, true);
  assert.equal(v.decision, 'monitor:pass');
  assert.equal(v.cost, 2);
  assert.equal(v.remaining, 8);
  const row = gw.ledger.entries.at(-1);
  assert.equal(row.mode, 'monitor');
  assert.equal(row.allowed, true);
  assert.equal(row.reason, 'monitor-only:missing-approval-token');
});

test('双轨审批：enforce 下无 token 真拒绝，账本与原因齐全，且不扣预算', () => {
  const gw = mkGateway({ mode: 'enforce', budget: 10 });
  const v = gw.authorize({ runId: 'run-1', caller: 'worker', tool: 'create_task' });
  assert.equal(v.allow, false);
  assert.equal(v.decision, 'denied:approval');
  assert.equal(v.reason, 'missing-approval-token');
  assert.equal(gw.budgets.get('run-1').spent, 0);
  const row = gw.ledger.entries.at(-1);
  assert.equal(row.eventType, 'gov:call');
  assert.equal(row.allowed, false);
});

test('双轨审批：token 单次有效；重放=已用尽；工具范围不符=拒绝', () => {
  const gw = mkGateway({ mode: 'enforce', budget: 100 });
  const { token } = gw.approvals.issue({ tool: 'get_task', runId: 'run-1', by: 'human#1' });
  assert.equal(gw.authorize({ runId: 'run-1', caller: 'w', tool: 'get_task', approvalToken: token }).allow, true);
  const replay = gw.authorize({ runId: 'run-1', caller: 'w', tool: 'get_task', approvalToken: token });
  assert.equal(replay.allow, false);
  assert.equal(replay.reason, 'consumed-approval-token');
  const { token: t2 } = gw.approvals.issue({ tool: 'get_task', runId: 'run-1' });
  const wrong = gw.authorize({ runId: 'run-1', caller: 'w', tool: 'bash', approvalToken: t2 });
  assert.equal(wrong.allow, false);
  assert.match(wrong.reason, /scope-mismatch-tool/);
});

test('双轨审批：过期 / 撤销 / 未知 token 一律真拒绝', () => {
  let clock = 1_000_000;
  const approvals = new ApprovalRegistry({ now: () => clock });
  const gw = new ToolGateway({ mode: 'enforce', approvals, logger: () => {} });
  gw.openRun({ runId: 'run-1', taskId: 'T1', budget: 10 });
  const { token } = approvals.issue({ runId: 'run-1', ttlMs: 1000 });
  clock += 5000;
  assert.equal(gw.authorize({ runId: 'run-1', tool: 'get_task', approvalToken: token }).reason, 'expired-approval-token');
  const { token: t3 } = approvals.issue({ runId: 'run-1' });
  approvals.revoke(t3);
  assert.equal(gw.authorize({ runId: 'run-1', tool: 'get_task', approvalToken: t3 }).reason, 'revoked-approval-token');
  assert.equal(gw.authorize({ runId: 'run-1', tool: 'get_task', approvalToken: 'apv_nope' }).reason, 'unknown-approval-token');
});

test('预算：enforce 耗尽硬停（拒绝 + run HALTED + 中断记录 + 现场 pending）', () => {
  const gw = mkGateway({ mode: 'enforce', budget: 5, costs: { dispatch: 5, bash: 2, tool: 1 } });
  const t = gw.approvals.issue({ runId: 'run-1', maxUses: 9 });
  gw.bindScene('run-1', () => ({ boardTask: 'T1', status: 'in_progress', eventSeq: 7 }));
  assert.equal(gw.authorize({ runId: 'run-1', tool: 'bash', approvalToken: t.token }).allow, true); // 2/5
  assert.equal(gw.authorize({ runId: 'run-1', tool: 'bash', approvalToken: t.token }).allow, true); // 4/5
  const call = gw.authorize({ runId: 'run-1', tool: 'bash', approvalToken: t.token, args: { cmd: 'echo hi' } });
  assert.equal(call.allow, false);
  assert.equal(call.decision, 'interrupted');
  assert.equal(call.runState, 'HALTED');
  assert.match(call.reason, /budget-exhausted/);
  assert.equal(gw.budgets.get('run-1').state, 'HALTED');
  const rec = gw.interrupts.get(call.interruptId);
  assert.equal(rec.state, 'INTERRUPTED');
  assert.equal(rec.pending[0].args.cmd, 'echo hi');
  assert.equal(rec.scene.eventSeq, 7);
  assert.ok(gw.ledger.entries.some(e => e.eventType === 'gov:budget_halted' && e.decision === 'interrupted'));
});

test('预算：monitor 超额只记不拦（对照组）', () => {
  const gw = mkGateway({ mode: 'monitor', budget: 2, costs: { dispatch: 5, bash: 2, tool: 1 } });
  const v = gw.authorize({ runId: 'run-1', tool: 'dispatch-tool', args: {} }); // tool 类 cost 1
  assert.equal(v.allow, true);
  const over = gw.authorize({ runId: 'run-1', tool: 'create_task', args: {} }); // dispatch cost 5 > 2
  assert.equal(over.allow, true);
  assert.match(over.reason, /monitor-only/);
  assert.equal(gw.budgets.get('run-1').state, 'RUNNING');
  assert.equal(gw.interrupts.list().length, 0);
});

test('中断：未裁决禁止恢复；裁决需人工 actor 与合法 decision', async () => {
  const ic = new InterruptController();
  const rec = ic.interrupt({ runId: 'r', reason: 'policy', pending: [{ tool: 'bash' }] });
  await assert.rejects(() => ic.resume(rec.id, { exec: () => 1 }), PolicyViolationError);
  assert.equal(ic.adjudicate(rec.id, { decision: 'resume' }).ok, false);
  assert.equal(ic.adjudicate(rec.id, { actor: 'ops', decision: 'maybe' }).ok, false);
  assert.equal(ic.get(rec.id).state, 'INTERRUPTED');
  assert.equal(ic.adjudicate(rec.id, { actor: 'ops', decision: 'abort' }).ok, true);
  assert.equal(ic.get(rec.id).state, 'ABORTED');
  await assert.rejects(() => ic.resume(rec.id, { exec: () => 1 }), PolicyViolationError);
});

test('中断可恢复：裁决 resume → 执行 pending → 状态 RESUMED，现场与结果保留', async () => {
  const gw = mkGateway({ mode: 'enforce', budget: 3, costs: { dispatch: 5, bash: 2, tool: 1 } });
  gw.bindScene('run-1', () => ({ task: 'T1', status: 'in_progress', events: 3 }));
  const token = gw.approvals.issue({ runId: 'run-1', maxUses: 5 }).token;
  gw.authorize({ runId: 'run-1', tool: 'bash', approvalToken: token }); // 2/3
  const hit = gw.authorize({ runId: 'run-1', tool: 'bash', approvalToken: token, args: { cmd: 'echo resume-me' } });
  assert.equal(hit.decision, 'interrupted');
  const executed = [];
  const out = await gw.adjudicateAndResume({
    interruptId: hit.interruptId, actor: 'human#7', decision: 'resume', topUp: 10,
    exec: call => { executed.push(call.args.cmd); return { ok: true, stdout: 'resume-me' }; }
  });
  assert.equal(out.ok, true);
  assert.deepEqual(executed, ['echo resume-me']);
  assert.equal(out.interrupt.state, 'RESUMED');
  assert.equal(out.interrupt.scene.status, 'in_progress');
  assert.equal(out.interrupt.results[0].value.stdout, 'resume-me');
  assert.equal(gw.budgets.get('run-1').state, 'RUNNING');
  assert.ok(gw.ledger.entries.some(e => e.eventType === 'gov:resumed'));
  // 恢复后同一 run 可继续计费
  const cont = gw.authorize({ runId: 'run-1', tool: 'bash', approvalToken: gw.approvals.issue({ runId: 'run-1' }).token });
  assert.equal(cont.allow, true);
});

test('工具收口：enforce 无 token 的 create_task 被拦（不建单）；有 token 建单成功', () => {
  const { board, taskId } = tmpBoard();
  const gw = mkGateway({ mode: 'enforce', budget: 100, taskId });
  const roster = [{ name: 'worker' }];
  const ctx = { roster, governance: gw.bindRun({ runId: 'run-1', taskId }) };
  const denied = callTool(board, 'manager', 'create_task', { title: 'blocked', spec: 'x', assignee: 'worker' }, ctx);
  assert.match(denied.error, /governance denied: missing-approval-token/);
  assert.equal(board.tasks.length, 1);
  const token = gw.approvals.issue({ runId: 'run-1', tool: 'create_task' }).token;
  const ctx2 = { roster, governance: gw.bindRun({ runId: 'run-1', taskId, approvalToken: token }) };
  const ok = callTool(board, 'manager', 'create_task', { title: 'allowed', spec: 'x', assignee: 'worker' }, ctx2);
  assert.ok(ok.id);
  assert.equal(board.tasks.length, 2);
  assert.ok(gw.ledger.entries.some(e => e.decision === 'call:ok'));
});

test('工具收口：monitor 下同样的未批调用放行但留痕（两档对照）', () => {
  const { board, taskId } = tmpBoard();
  const gw = mkGateway({ mode: 'monitor', budget: 100, taskId });
  const ctx = { roster: [{ name: 'worker' }], governance: gw.bindRun({ runId: 'run-1', taskId }) };
  const out = callTool(board, 'manager', 'create_task', { title: 'monitor-ok', spec: 'x', assignee: 'worker' }, ctx);
  assert.ok(out.id);
  assert.equal(board.tasks.length, 2);
  const row = gw.ledger.entries.find(e => e.eventType === 'gov:call');
  assert.equal(row.decision, 'monitor:pass');
  assert.equal(row.mode, 'monitor');
});

test('账本：seq 单调；脱敏参数不落 token/口令；store 失败 fail-open 不影响判定', async () => {
  const gw = mkGateway({ mode: 'monitor', budget: 100 });
  const fakeStore = { append: () => { throw new Error('db down'); }, saveInterrupt: () => { throw new Error('db down'); } };
  gw.store = fakeStore;
  gw.authorize({ runId: 'run-1', tool: 'bash', args: { cmd: 'echo', apiKey: 'sk-live-xxx' } });
  gw.authorize({ runId: 'run-1', tool: 'bash' });
  const seqs = gw.ledger.entries.map(e => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(seqs[0], 1);
  assert.deepEqual(sanitize({ apiKey: 'sk-1', nested: { token: 't' }, ok: 'v' }), { apiKey: '[REDACTED]', nested: { token: '[REDACTED]' }, ok: 'v' });
  const settled = await gw.settle();
  assert.equal(settled.flushed, 2);
  assert.equal(gw.ledger.stats.denied, 0);
});

test('PG 落账适配器：DDL 幂等 + 事件列写入（假 pool 断言 SQL 形状）', async () => {
  const calls = [];
  const pool = { query: async (text, params) => { calls.push({ text, params }); return { rows: [] }; } };
  const store = new PgGovernanceStore({ pool, logger: () => {} });
  await store.applySchema();
  assert.ok(calls.filter(c => /ADD COLUMN IF NOT EXISTS/.test(c.text)).length >= 5);
  assert.ok(calls.some(c => /CREATE TABLE IF NOT EXISTS router_governance_runs/.test(c.text)));
  await store.append({
    runId: 'run-1', taskId: 'T3', eventType: 'gov:call', caller: 'worker', tool: 'bash', toolClass: 'bash',
    decision: 'denied:approval', allowed: false, cost: 0, remaining: 9, mode: 'enforce', approvalId: null, reason: 'missing-approval-token', extra: {}
  });
  const ins = calls.find(c => /INSERT INTO router_task_events/.test(c.text));
  assert.ok(ins);
  assert.equal(ins.params[0], 3);
  assert.equal(ins.params[4], 0);
  assert.equal(ins.params[5], 9);
  assert.equal(ins.params[6], 'enforce');
  assert.equal(ins.params[8], 'denied:approval');
});

test('Ledger/BudgetBook 基础：只追加、按 run 过滤、topUp 解除 HALTED', () => {
  const ledger = new Ledger({ mode: 'enforce' });
  ledger.record({ runId: 'a', tool: 'x', decision: 'allowed', allowed: true, cost: 1 });
  ledger.record({ runId: 'b', tool: 'x', decision: 'denied:approval', allowed: false });
  assert.equal(ledger.byRun('a').length, 1);
  assert.equal(ledger.stats.recorded, 2);
  const bb = new BudgetBook({ mode: 'enforce' });
  bb.open({ runId: 'r', limit: 3 });
  assert.deepEqual(bb.charge({ runId: 'r', units: 2 }), { ok: true, over: false, spent: 2, limit: 3, remaining: 1, state: 'RUNNING' });
  assert.equal(bb.charge({ runId: 'r', units: 2 }).state, 'HALTED');
  assert.equal(bb.charge({ runId: 'r', units: 0 }).ok, false);
  bb.topUp({ runId: 'r', units: 5, by: 'ops' });
  assert.equal(bb.get('r').state, 'RUNNING');
  assert.equal(bb.charge({ runId: 'r', units: 2 }).ok, true);
});
