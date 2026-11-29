// M4 S4/S5 · P3 结算账本 / P4 预算 hardstop（选项 A：就地复用 core/governance.mjs）。
// 覆盖：结算 5 步序投影 / 预留-提交-释放 / hardstop 两档对照 / governance↔15 点映射 / router 收口绑定。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Board } from './board.mjs';
import { ToolGateway, Ledger, BudgetBook, governanceMode } from './governance.mjs';
import {
  SETTLEMENT_STEPS, stepOfEntry, P3SettlementLedger, P4BudgetHardstop,
  GOVERNANCE_POINT_MAP, assertPointMap, bindRouterGovernance
} from './governance-p34.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const tmpBoard = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-p34-'));
  const board = new Board(path.join(dir, 'board.json'));
  board.createTask({ title: 'p3 task', spec: 'x', assignee: 'worker' }, 'manager');
  return { board, taskId: board.tasks[0].id, dir };
};

test('P3 · 结算 5 步序常量与条目归类（open/authorize/halt/adjudicate/close）', () => {
  assert.deepEqual([...SETTLEMENT_STEPS], ['open', 'authorize', 'halt', 'adjudicate', 'close']);
  assert.equal(stepOfEntry({ eventType: 'settle:open' }), 'open');
  assert.equal(stepOfEntry({ eventType: 'gov:call' }), 'authorize');
  assert.equal(stepOfEntry({ eventType: 'gov:budget_halted' }), 'halt');
  assert.equal(stepOfEntry({ eventType: 'gov:interrupted' }), 'halt');
  assert.equal(stepOfEntry({ eventType: 'gov:adjudicated' }), 'adjudicate');
  assert.equal(stepOfEntry({ eventType: 'gov:resumed' }), 'adjudicate');
  assert.equal(stepOfEntry({ eventType: 'settle:close' }), 'close');
  assert.equal(stepOfEntry({ eventType: 'gov:something-else' }), null);
});

test('P3 · 结算单：open → authorize(3) → close，合计与 order_ok 正确', () => {
  const gateway = new ToolGateway({ mode: 'monitor', logger: () => {} });
  gateway.openRun({ runId: 'caller:worker', taskId: 'T1', budget: 100 });
  const p3 = new P3SettlementLedger({ ledger: gateway.ledger });
  p3.open({ runId: 'caller:worker', taskId: 'T1', budget: 100 });
  for (let i = 0; i < 3; i++) gateway.authorize({ runId: 'caller:worker', caller: 'worker', tool: 'list_tasks' });
  p3.close({ runId: 'caller:worker', state: 'CLOSED' });
  const st = p3.statement('caller:worker');
  assert.equal(st.opened, true);
  assert.equal(st.closed, true);
  assert.equal(st.steps.open, 1);
  assert.equal(st.steps.authorize.total, 3);
  assert.equal(st.steps.authorize.allowed, 3);
  assert.equal(st.steps.authorize.denied, 0);
  assert.equal(st.steps.close, 1);
  assert.equal(st.totals.charged, 3);          // tool 类单价 1
  assert.equal(st.totals.remaining, 97);
  assert.equal(st.order_ok, true);
});

test('P3 · 结算单：中断 → 人工裁决恢复 → 闭账，halt 先于 adjudicate、close 收尾', async () => {
  const gateway = new ToolGateway({ mode: 'enforce', logger: () => {} });
  gateway.openRun({ runId: 'run-halt', taskId: 'T2', budget: 10 });
  const p3 = new P3SettlementLedger({ ledger: gateway.ledger });
  p3.open({ runId: 'run-halt', taskId: 'T2', budget: 10 });
  const rec = gateway.interruptRun({ runId: 'run-halt', reason: 'budget-exhausted', pending: [] });
  const out = await gateway.adjudicateAndResume({ interruptId: rec.id, actor: 'ops#1', decision: 'resume', topUp: 5, exec: async () => 'ok' });
  assert.equal(out.ok, true);
  p3.close({ runId: 'run-halt', state: 'RESUMED' });
  const st = p3.statement('run-halt');
  assert.equal(st.steps.halt, 1);
  assert.equal(st.steps.adjudicate, 2);        // gov:adjudicated + gov:resumed
  assert.equal(st.steps.close, 1);
  assert.equal(st.order_ok, true);
  assert.equal(st.closed, true);
});

test('P4 · 预留 → 提交 / 释放：held 计入可用额度，提交才扣 spent', () => {
  const budgets = new BudgetBook({ mode: 'enforce' });
  budgets.open({ runId: 'r1', limit: 10 });
  const p4 = new P4BudgetHardstop({ budgets });
  assert.equal(p4.available('r1'), 10);

  const hold = p4.reserve({ runId: 'r1', units: 4, purpose: 'bash' });
  assert.equal(hold.ok, true);
  assert.equal(p4.heldUnits('r1'), 4);
  assert.equal(p4.available('r1'), 6, '预留占住额度但不扣 spent');
  assert.equal(budgets.get('r1').spent, 0);

  const commit = p4.commit({ runId: 'r1', holdId: hold.holdId });
  assert.equal(commit.ok, true);
  assert.equal(commit.spent, 4);
  assert.equal(budgets.get('r1').spent, 4);
  assert.equal(p4.heldUnits('r1'), 0);
  assert.equal(p4.available('r1'), 6);

  const hold2 = p4.reserve({ runId: 'r1', units: 3 });
  const rel = p4.release({ runId: 'r1', holdId: hold2.holdId });
  assert.deepEqual(rel, { ok: true, released: 3, available: 6 });
  assert.equal(p4.commit({ runId: 'r1', holdId: hold2.holdId }).ok, false, '释放后的 hold 不可再提交');
  assert.equal(p4.reconcile('r1').held, 0);
  assert.equal(p4.reconcile('missing'), null);
});

test('P4 · hardstop 两档对照：enforce 余额不足 → run HALTED；monitor 只记不拦', () => {
  const enforceBudgets = new BudgetBook({ mode: 'enforce' });
  enforceBudgets.open({ runId: 'r-e', limit: 5 });
  const p4e = new P4BudgetHardstop({ budgets: enforceBudgets });
  assert.equal(p4e.guard({ runId: 'r-e', units: 3 }).decision, 'affordable');
  const stop = p4e.guard({ runId: 'r-e', units: 9 });
  assert.equal(stop.decision, 'hardstop');
  assert.equal(stop.allow, false);
  assert.equal(stop.state, 'HALTED');
  assert.match(stop.reason, /budget-exhausted:0\+9>5/);
  assert.equal(enforceBudgets.get('r-e').state, 'HALTED');
  // HALTED 后再次 guard 仍是硬停（额度不会自己回来）
  assert.equal(p4e.guard({ runId: 'r-e', units: 1 }).decision, 'hardstop');
  assert.equal(p4e.guard({ runId: 'nope', units: 1 }).decision, 'unknown-run');

  const monitorBudgets = new BudgetBook({ mode: 'monitor' });
  monitorBudgets.open({ runId: 'r-m', limit: 2 });
  const p4m = new P4BudgetHardstop({ budgets: monitorBudgets });
  const over = p4m.guard({ runId: 'r-m', units: 99 });
  assert.equal(over.decision, 'monitor:over');
  assert.equal(over.allow, true);
  assert.match(over.reason, /monitor-only/);
  assert.equal(monitorBudgets.get('r-m').state, 'RUNNING');
});

test('P4 · ∞ 预算（Router 默认开簿）永远 affordable，reservation 不误判', () => {
  const budgets = new BudgetBook({ mode: 'enforce' });
  budgets.open({ runId: 'inf', limit: Infinity });
  const p4 = new P4BudgetHardstop({ budgets });
  assert.equal(p4.available('inf'), Infinity);
  assert.equal(p4.guard({ runId: 'inf', units: 10_000 }).decision, 'affordable');
  const hold = p4.reserve({ runId: 'inf', units: 5 });
  assert.equal(p4.commit({ runId: 'inf', holdId: hold.holdId }).ok, true);
  assert.equal(budgets.get('inf').state, 'RUNNING');
});

test('governance ↔ 15 点映射：P3/P4 已落地（不可裁）、P5/C3/R5 降级且有 skill 规则落点', () => {
  const res = assertPointMap();
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  assert.equal(GOVERNANCE_POINT_MAP.P3.status, 'landed');
  assert.equal(GOVERNANCE_POINT_MAP.P4.status, 'landed');
  for (const point of ['P5', 'C3', 'R5']) {
    const entry = GOVERNANCE_POINT_MAP[point];
    assert.equal(entry.status, 'degraded', `${point} 应走降级档`);
    assert.ok(fs.existsSync(path.join(ROOT, entry.rule)), `${point} skill 规则缺失：${entry.rule}`);
    assert.match(entry.fidelity, /降级/);
  }
  // 复用点：账本/预算不是新写的第二套实现
  assert.ok(GOVERNANCE_POINT_MAP.P3.impl.some(p => p.includes('core/governance.mjs')));
  assert.ok(GOVERNANCE_POINT_MAP.P4.impl.some(p => p.includes('core/governance.mjs')));
  // 反作弊：P3/P4 的实作文件必须在仓内，且映射里不得出现「待落地」
  for (const point of ['P3', 'P4']) {
    for (const impl of GOVERNANCE_POINT_MAP[point].impl) {
      const file = impl.split('#')[0];
      assert.ok(fs.existsSync(path.join(ROOT, file)), `实作缺失：${file}`);
      assert.doesNotMatch(impl, /待落地/);
    }
  }
});

test('Router 收口：monitor 下放行且逐条留痕；run 惰性开簿一次；haltTask 落 failed', async () => {
  const { board, taskId, dir } = tmpBoard();
  const gateway = new ToolGateway({ mode: 'monitor', logger: () => {} });
  const gov = bindRouterGovernance({ gateway, board });
  assert.equal(gov.mode, 'monitor');

  const guard1 = gov.guardToolCall({ caller: 'manager', name: 'create_task', args: { task_id: taskId } });
  assert.equal(guard1, null, 'monitor 永不拦');
  const guard2 = gov.guardToolCall({ caller: 'worker', name: 'list_tasks', args: {} });
  assert.equal(guard2, null);

  const runs = gov.runs();
  assert.equal(runs.length, 2, 'task:T1 与 caller:worker 各开一簿');
  assert.deepEqual(runs.map(r => r.runId).sort(), [`caller:worker`, `task:${taskId}`].sort());

  // 同 run 再来一次不得重复开簿
  gov.guardToolCall({ caller: 'worker', name: 'list_tasks', args: {} });
  assert.equal(gov.runs().length, 2);

  const row = gov.recordToolCall({ caller: 'manager', name: 'create_task', args: { task_id: taskId }, result: { id: taskId } });
  assert.equal(row.decision, 'call:ok');
  assert.equal(row.mode, 'monitor');

  const errRow = gov.recordToolCall({ caller: 'manager', name: 'create_task', args: { task_id: taskId }, result: { error: 'nope' } });
  assert.equal(errRow.decision, 'call:error');
  assert.equal(errRow.allowed, false);

  assert.ok(gov.snapshot().ledger.entries >= 4);
  assert.deepEqual(await gov.settle(), { flushed: 0 }); // 无 store：无待冲刷写

  const halted = gov.haltTask({ taskId, reason: 'budget-exhausted' });
  assert.equal(halted.status, 'failed');
  assert.match(String(halted.result), /governance halted: budget-exhausted/);
  assert.equal(gov.haltTask({ taskId: null, reason: 'x' }), null);

  assert.throws(() => bindRouterGovernance({}), /需要 ToolGateway/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Router 收口：enforce 下无批准 token 真拒绝（拒绝形状可直接当工具返回）', () => {
  const { taskId, dir } = tmpBoard();
  const gateway = new ToolGateway({ mode: 'enforce', logger: () => {} });
  const gov = bindRouterGovernance({ gateway });
  const denial = gov.guardToolCall({ caller: 'manager', name: 'create_task', args: { task_id: taskId } });
  assert.ok(denial && denial.error);
  assert.match(denial.error, /governance denied: missing-approval-token/);
  assert.equal(denial.governance.decision, 'denied:approval');
  assert.equal(denial.governance.mode, 'enforce');
  // 账本留痕（enforce 拒绝也记账）
  assert.ok(gateway.ledger.entries.some(e => e.decision === 'denied:approval'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('档位：ROUTER_GOVERNANCE_MODE 只认 monitor/enforce（默认 monitor，非法回落 monitor）', () => {
  assert.equal(governanceMode({}), 'monitor');
  assert.equal(governanceMode({ ROUTER_GOVERNANCE_MODE: 'enforce' }), 'enforce');
  assert.equal(governanceMode({ ROUTER_GOVERNANCE_MODE: 'off' }), 'monitor');
  const budgets = new BudgetBook({ mode: governanceMode({}) });
  budgets.open({ runId: 'r', limit: 1 });
  assert.equal(new P4BudgetHardstop({ budgets }).guard({ runId: 'r', units: 5 }).decision, 'monitor:over');
});
