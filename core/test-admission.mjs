// P1 准入（双锁 checkout + facts→decision 纯函数）单测（M2⑤）。
// 验收口径（spec M2）：15 错误码全覆盖表驱动测试；并发 checkout 竞争用例（后到者拿明确错误码）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideAdmission, admit, admissionMode, createCheckoutLocks } from './admission.mjs';
import { P1_ERROR_CODES } from './tool-contract.mjs';

/** 一份全部合法的基准事实包（逐用例只破坏一个字段，触发唯一错误码）。 */
const baseFacts = () => ({
  task: { id: 'T1', status: 'pending', assignee: 'dev' },
  assignee: 'dev',
  roster: ['dev', 'qa'],
  dependencies: [{ id: 'T0', status: 'done' }],
  concurrency: { running: 0, limit: 2 },
  permission: { requested: 1, ceiling: 2 },
  guardBlocked: false,
  budget: { remaining: 10 },
  leaseHeld: false,
  workspaceDirty: false,
  planGraph: { valid: true },
  verification: { command: 'node --test' },
  idempotency: { key: 'k1', seen: [] }
});

/** 15 错误码 → 触发它的事实破坏（表驱动全覆盖）。 */
const CODE_CASES = Object.freeze([
  ['ADMISSION_DENIED_UNKNOWN_TASK', f => { f.task = null; }],
  ['ADMISSION_DENIED_TASK_NOT_PENDING', f => { f.task.status = 'in_progress'; }],
  ['ADMISSION_DENIED_UNKNOWN_ASSIGNEE', f => { f.assignee = 'ghost'; }],
  ['ADMISSION_DENIED_ROSTER_MISMATCH', f => { f.task.assignee = 'qa'; f.assignee = 'dev'; }],
  ['ADMISSION_DENIED_DEPENDENCY_UNMET', f => { f.dependencies = [{ id: 'T0', status: 'pending' }]; }],
  ['ADMISSION_DENIED_DEPENDENCY_FAILED', f => { f.dependencies = [{ id: 'T0', status: 'failed' }]; }],
  ['ADMISSION_DENIED_CONCURRENCY_EXCEEDED', f => { f.concurrency = { running: 2, limit: 2 }; }],
  ['ADMISSION_DENIED_PERMISSION_CEILING', f => { f.permission = { requested: 3, ceiling: 2 }; }],
  ['ADMISSION_DENIED_GUARD_BLOCKED', f => { f.guardBlocked = true; }],
  ['ADMISSION_DENIED_BUDGET_EXHAUSTED', f => { f.budget = { remaining: 0 }; }],
  ['ADMISSION_DENIED_LEASE_HELD', f => { f.leaseHeld = true; }],
  ['ADMISSION_DENIED_WORKSPACE_DIRTY', f => { f.workspaceDirty = true; }],
  ['ADMISSION_DENIED_PLAN_GRAPH_INVALID', f => { f.planGraph = { valid: false, reason: 'missing worktree' }; }],
  ['ADMISSION_DENIED_VERIFICATION_MISSING', f => { f.verification = { command: null }; }],
  ['ADMISSION_DENIED_IDEMPOTENCY_DUPLICATE', f => { f.idempotency = { key: 'k1', seen: ['k1'] }; }]
]);

test('15 错误码全覆盖：每码恰有一条触发用例，基准事实包放行', () => {
  assert.equal(decideAdmission(baseFacts()).ok, true);
  assert.deepEqual([...CODE_CASES.map(([code]) => code)].sort(), [...P1_ERROR_CODES].sort(), '用例表与冻结码表逐条对应（集合相等）');
  for (const [code, mutate] of CODE_CASES) {
    const facts = baseFacts();
    mutate(facts);
    const res = decideAdmission(facts);
    assert.equal(res.ok, false, `${code} 应拒绝`);
    assert.equal(res.code, code, `触发码应为 ${code}，实际 ${res.code}`);
    assert.equal(res.decision, 'deny');
    assert.ok(res.detail, '拒绝必带 detail');
  }
});

test('判定顺序确定性：多破坏并存时命中码稳定（先基础后策略）', () => {
  const facts = baseFacts();
  facts.task = null; // 同时破坏 task 与 assignee
  facts.assignee = 'ghost';
  assert.equal(decideAdmission(facts).code, 'ADMISSION_DENIED_UNKNOWN_TASK');
});

test('档位开关：ROUTER_ADMISSION=legacy 旁路放行（回滚可达），table 显式拒绝', () => {
  const facts = baseFacts();
  facts.guardBlocked = true;
  assert.equal(admit(facts, { ROUTER_ADMISSION: 'legacy' }).decision, 'legacy-bypass');
  assert.equal(admit(facts, {}).code, 'ADMISSION_DENIED_GUARD_BLOCKED', '默认 table 档照常拒绝');
  assert.equal(admissionMode({}), 'table');
  assert.throws(() => admissionMode({ ROUTER_ADMISSION: 'bogus' }), /只能是 table 或 legacy/);
});

test('双锁 checkout：后到者拿 ADMISSION_DENIED_LEASE_HELD；同 run 重入幂等；过期可回收', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-'));
  let nowMs = Date.now();
  const locks = createCheckoutLocks({ dir, ttlMs: 1000, clock: () => new Date(nowMs) });

  assert.equal(locks.acquireCheckout('T1', 'run-a').ok, true);
  const second = locks.acquireCheckout('T1', 'run-b');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'ADMISSION_DENIED_LEASE_HELD', '后到者拿明确错误码，不静默排队');
  assert.equal(locks.acquireCheckout('T1', 'run-a').ok, true, '同 run 重入 = 幂等覆盖');

  // 双锁语义：checkout 与 execution 分开占位
  assert.equal(locks.acquireExecution('T1', 'run-a').ok, true);
  assert.equal(locks.releaseCheckout('T1', 'run-b').ok, false, '非持有者不能释放');
  assert.equal(locks.releaseCheckout('T1', 'run-a').released, true);

  // 过期回收：TTL 外可被 reap（执行锁仍被 run-a 持有 → 先等过期）
  nowMs += 2000;
  const reaped = locks.reapExpired();
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].kind, 'execution');
  assert.equal(locks.acquireExecution('T1', 'run-b').ok, true, '过期锁回收后可被新 run 拿到');
  fs.rmSync(dir, { recursive: true, force: true });
});
