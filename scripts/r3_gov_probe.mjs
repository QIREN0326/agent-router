#!/usr/bin/env node
// R3 治理端到端取证（一次性 PG 5433）：
//   A monitor 只记不拦（对照组）· B 双轨审批真拒绝 · C 预算耗尽硬停 · D 中断→现场保留→人工裁决→恢复继续
// 用法：ROUTER_PG_URL=postgres://... node scripts/r3_gov_probe.mjs [--out <json>]
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pgPkg from 'pg';
import { Board } from '../core/board.mjs';
import { callTool } from '../core/tools.mjs';
import { ToolGateway, PgGovernanceStore, DEFAULT_COSTS } from '../core/governance.mjs';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PGURL = process.env.ROUTER_PG_URL;
if (!PGURL) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const RUN_DIR = 'D:/HermesData/cache/lv3_work/r3_run';
fs.mkdirSync(RUN_DIR, { recursive: true });
const OUT = opt('out', path.join(RUN_DIR, 'r3_gov_evidence.json'));
const rejections = [];
const notes = [];
const logger = line => { rejections.push(line); console.log(line); };

const schemaSql = fs.readFileSync(new URL('./r1_schema.sql', import.meta.url), 'utf8');
const pool = new pgPkg.Pool({ connectionString: PGURL, max: 4 });
await pool.query(schemaSql);
const store = new PgGovernanceStore({ pool, logger: e => logger(`[governance] store fail-open: ${e?.message || e}`) });
await store.applySchema();
await pool.query('TRUNCATE router_task_events, router_governance_runs, router_governance_interrupts, router_tickets RESTART IDENTITY CASCADE');

// 4 张 PG 票（与内存任务板 T1..T4 同号，事件 ticket_id 合法）
for (let i = 1; i <= 4; i++) {
  await pool.query(
    `INSERT INTO router_tickets (id, idempotency_key, task_id, title, assignee, status, claim_state, checkout_run_id, execution_run_id)
     VALUES ($1,$2,$3,$4,'worker','in_progress','CLAIMED',$5,$5)`,
    [i, `r3:gov:${i}`, `T${i}`, `r3 gov scenario ${i}`, `r3-${i}`]);
}
const boardFile = path.join(RUN_DIR, 'board_r3_gov.json');
try { fs.unlinkSync(boardFile); } catch {}
const board = new Board(boardFile);
for (let i = 1; i <= 4; i++) {
  const t = board.createTask({ title: `r3 gov scenario ${i}`, spec: 'governance', assignee: 'worker' }, 'probe');
  board.updateTask(t.id, { status: 'in_progress' }, 'probe');
}
const roster = [{ name: 'worker', description: 'probe worker' }];
const pgWrites = [];
const settleAll = async (...gws) => {
  for (const gw of gws) await gw.settle();
  await Promise.all(pgWrites);
};
const tail = (rows, n = 8) => rows.slice(-n);
const decisionsOf = rows => rows.map(r => `${r.event_type}:${r.decision}`);

// ── A · monitor 只记不拦（对照组）───────────────────────────────────────────
const gwA = new ToolGateway({ mode: 'monitor', store, logger: () => {} });
gwA.openRun({ runId: 'r3-monitor', taskId: 'T1', budget: 3 });
const a1 = gwA.authorize({ runId: 'r3-monitor', caller: 'worker', tool: 'bash', args: { cmd: 'echo monitor-1' } });
const a2 = gwA.authorize({ runId: 'r3-monitor', caller: 'worker', tool: 'create_task', args: { title: 'x' } });
await settleAll(gwA);
let evA = await store.readRunEvents('r3-monitor');
const monitorOnly = {
  ok: a1.allow && a2.allow && a2.decision === 'monitor:pass' && /monitor-only/.test(a2.reason || '')
    && gwA.budgets.get('r3-monitor').state === 'RUNNING' && gwA.interrupts.list().length === 0
    && evA.length === 2 && evA.every(r => r.decision === 'monitor:pass'),
  calls: [
    { tool: 'bash', allow: a1.allow, decision: a1.decision, cost: a1.cost, remaining: a1.remaining },
    { tool: 'create_task', allow: a2.allow, decision: a2.decision, reason: a2.reason }
  ],
  budget: gwA.budgets.get('r3-monitor'),
  dbEvents: decisionsOf(evA)
};
notes.push(`A monitor: spent=${gwA.budgets.get('r3-monitor').spent}/limit=3（超额仍放行，仅记账）`);

// ── B · 双轨审批：旧批准路径真拒绝 ──────────────────────────────────────────
const gwB = new ToolGateway({ mode: 'enforce', store, logger: () => {} });
gwB.openRun({ runId: 'r3-approval', taskId: 'T2', budget: 100 });
const ctxDenied = { roster, governance: gwB.bindRun({ runId: 'r3-approval', taskId: 'T2' }) };
const deniedCall = callTool(board, 'manager', 'list_tasks', {}, ctxDenied);
logger(`[governance] DENY run=r3-approval tool=list_tasks reason=${deniedCall?.governance?.reason || 'unknown'}`);
const tokenB = gwB.approvals.issue({ runId: 'r3-approval', tool: 'list_tasks', by: 'human#ops-b', note: 'R3 双轨审批' });
const ctxAllowed = { roster, governance: gwB.bindRun({ runId: 'r3-approval', taskId: 'T2', approvalToken: tokenB.token }) };
const allowedCall = callTool(board, 'manager', 'list_tasks', {}, ctxAllowed);
await settleAll(gwB);
const evB = await store.readRunEvents('r3-approval');
const approval = {
  ok: !!deniedCall?.error && /missing-approval-token/.test(deniedCall.error)
    && Array.isArray(allowedCall) && allowedCall.length === 4
    && evB.some(r => r.decision === 'denied:approval')
    && evB.some(r => r.decision === 'allowed')
    && gwB.budgets.get('r3-approval').spent === 1,
  deniedResponse: deniedCall,
  approvalToken: { id: tokenB.approval.id, by: tokenB.approval.by, maxUses: tokenB.approval.maxUses },
  allowedResultShape: Array.isArray(allowedCall) ? `tasks=${allowedCall.length}` : String(allowedCall),
  dbEvents: decisionsOf(evB)
};

// ── C · 预算耗尽硬停（拒绝 + run 终态 + 任务板终态）────────────────────────
const gwC = new ToolGateway({
  mode: 'enforce', store, logger: () => {},
  onHalt: ({ taskId, reason }) => {
    board.updateTask(taskId, { status: 'failed', result: `governance halted: ${reason}` }, 'governance');
    pgWrites.push(pool.query(
      `UPDATE router_tickets SET status='failed', result=$2, finished_at=now(), updated_at=now() WHERE id=$1`,
      [Number(String(taskId).slice(1)), `governance halted: ${reason}`]));
  }
});
gwC.openRun({ runId: 'r3-budget', taskId: 'T3', budget: 5 });
const tokenC = gwC.approvals.issue({ runId: 'r3-budget', maxUses: 9 }).token;
const c1 = gwC.authorize({ runId: 'r3-budget', caller: 'worker', tool: 'bash', approvalToken: tokenC });
const c2 = gwC.authorize({ runId: 'r3-budget', caller: 'worker', tool: 'bash', approvalToken: tokenC });
const c3 = gwC.authorize({ runId: 'r3-budget', caller: 'worker', tool: 'bash', approvalToken: tokenC, args: { cmd: 'echo over-budget' } });
logger(`[governance] HALT run=r3-budget reason=${c3.reason || 'unknown'} state=${c3.runState || '-'}`);
await settleAll(gwC);
const evC = await store.readRunEvents('r3-budget');
const intC = c3.interruptId ? await store.readInterrupt(c3.interruptId) : null;
const runC = (await pool.query('SELECT state, reason, budget_limit, spent FROM router_governance_runs WHERE run_id=$1', ['r3-budget'])).rows[0];
const ticketC = (await pool.query('SELECT status, result FROM router_tickets WHERE id=3')).rows[0];
const budgetHardStop = {
  ok: c1.allow && c2.allow && !c3.allow && c3.decision === 'interrupted' && c3.runState === 'HALTED'
    && /budget-exhausted/.test(c3.reason) && gwC.budgets.get('r3-budget').state === 'HALTED'
    && board.task('T3').status === 'failed' && /governance halted/.test(String(board.task('T3').result))
    && ticketC.status === 'failed'
    && runC?.state === 'HALTED' && /budget-exhausted/.test(String(runC.reason))
    && evC.some(r => r.event_type === 'gov:budget_halted') && evC.some(r => r.event_type === 'gov:interrupted')
    && intC?.state === 'INTERRUPTED' && intC?.pending?.[0]?.args?.cmd === 'echo over-budget',
  charges: [c1, c2, c3].map(v => ({ allow: v.allow, decision: v.decision, cost: v.cost, remaining: v.remaining, runState: v.runState ?? null })),
  boardTask: { id: 'T3', status: board.task('T3').status, result: board.task('T3').result },
  pgRun: runC, pgTicket: ticketC,
  interrupt: intC ? { id: intC.id, state: intC.state, reason: intC.reason, policy: intC.policy, pending: intC.pending } : null,
  dbEvents: decisionsOf(evC)
};

// ── D · 中断 → 现场保留 → 人工裁决 → 恢复继续 ──────────────────────────────
const gwD = new ToolGateway({ mode: 'enforce', store, logger: () => {} });
gwD.openRun({ runId: 'r3-resume', taskId: 'T4', budget: 3 });
const scene = () => {
  const t = board.task('T4');
  return { taskId: t.id, status: t.status, updated_at: t.updated_at, ledgerSeq: gwD.ledger.entries.length, interruptCount: gwD.interrupts.list().length };
};
gwD.bindScene('r3-resume', scene);
const tokenD = gwD.approvals.issue({ runId: 'r3-resume', maxUses: 9 }).token;
const d1 = gwD.authorize({ runId: 'r3-resume', caller: 'worker', tool: 'bash', approvalToken: tokenD });
const before = scene();
const d2 = gwD.authorize({ runId: 'r3-resume', caller: 'worker', tool: 'bash', approvalToken: tokenD, args: { cmd: 'echo resume-me' } });
logger(`[governance] INTERRUPT run=r3-resume reason=${d2.reason || 'unknown'} state=${d2.runState || '-'}`);
const afterInterrupt = scene();
const interruptedRow = (await store.readRunEvents('r3-resume')).find(r => r.event_type === 'gov:interrupted');
let premature;
try { await gwD.interrupts.resume(d2.interruptId, { exec: () => null }); premature = 'allowed'; }
catch (e) { premature = { rejected: true, name: e.name, message: e.message }; }
const executed = [];
const resumed = await gwD.adjudicateAndResume({
  interruptId: d2.interruptId, actor: 'human#ops-r3', decision: 'resume', note: 'R3 人工裁决：补预算后恢复', topUp: 10,
  exec: async call => {
    const { stdout } = await execFileAsync(process.execPath, ['-e', "process.stdout.write('resume-ok')"], { windowsHide: true, timeout: 15000 });
    executed.push({ cmd: call.args?.cmd, stdout });
    return { ok: true, stdout };
  }
});
const cont = gwD.authorize({ runId: 'r3-resume', caller: 'worker', tool: 'bash', approvalToken: gwD.approvals.issue({ runId: 'r3-resume', by: 'human#ops-r3' }).token, args: { cmd: 'echo after-resume' } });
board.updateTask('T4', { status: 'done', result: 'resumed and continued after adjudication' }, 'worker');
await pool.query(`UPDATE router_tickets SET status='done', result='resumed and continued after adjudication', finished_at=now(), updated_at=now() WHERE id=4`);
await settleAll(gwD);
const after = scene();
const evD = await store.readRunEvents('r3-resume');
const intD = await store.readInterrupt(d2.interruptId);
const runD = (await pool.query('SELECT state, reason, budget_limit, spent FROM router_governance_runs WHERE run_id=$1', ['r3-resume'])).rows[0];
const interruptResume = {
  ok: d1.allow && d2.decision === 'interrupted' && premature?.rejected === true
    && resumed.ok === true && resumed.interrupt.state === 'RESUMED'
    && executed.length === 1 && executed[0].stdout === 'resume-ok'
    && cont.allow === true
    && before.taskId === after.taskId && before.status === 'in_progress' && after.status === 'done'
    && after.ledgerSeq > before.ledgerSeq
    && intD?.state === 'RESUMED' && intD?.adjudication?.actor === 'human#ops-r3'
    && intD?.results?.[0]?.ok === true
    && evD.some(r => r.event_type === 'gov:interrupted') && evD.some(r => r.event_type === 'gov:adjudicated') && evD.some(r => r.event_type === 'gov:resumed')
    && runD?.state === 'RUNNING',
  sequence: ['interrupt→' + d2.decision, 'resume-without-adjudication→' + (premature?.rejected ? 'rejected' : premature), 'adjudicate(resume,topUp=10)→RESUMED', 'continue→' + (cont.allow ? 'allowed' : 'denied')],
  before, afterInterrupt, after,
  interrupt: { id: d2.interruptId, state: intD?.state, adjudication: intD?.adjudication, scene: intD?.scene, pending: intD?.pending, results: intD?.results },
  executed, resumedState: resumed.interrupt.state, pgRun: runD,
  dbEvents: decisionsOf(evD),
  ledgerTail: tail(gwD.ledger.entries, 6)
};

// ── 汇总 ───────────────────────────────────────────────────────────────────
const dbEvents = (await pool.query(
  `SELECT event_type, decision, cost_units, budget_remaining, governance_mode, approval_id,
          payload->>'runId' AS run_id, payload->>'tool' AS tool, created_at
     FROM router_task_events ORDER BY seq`)).rows;
const dbRuns = (await pool.query('SELECT run_id, task_id, state, reason, budget_limit, spent FROM router_governance_runs ORDER BY run_id')).rows;
const dbInterrupts = (await pool.query('SELECT id, run_id, task_id, state, reason, adjudication->>\'actor\' AS adjudicator FROM router_governance_interrupts ORDER BY id')).rows;
const checks = { monitorOnly, approval, budgetHardStop, interruptResume };
const ok = Object.values(checks).every(c => c.ok === true);
const evidence = {
  at: new Date().toISOString(),
  env: { governance_mode_env: process.env.ROUTER_GOVERNANCE_MODE || '(unset→monitor)', pg: '127.0.0.1:5433 一次性隔离实例' },
  checks,
  ok,
  evidence: { rejections, notes },
  db: { events: dbEvents, runs: dbRuns, interrupts: dbInterrupts }
};
fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({
  ok,
  monitorOnly: monitorOnly.ok,
  approval: approval.ok,
  budgetHardStop: budgetHardStop.ok,
  interruptResume: interruptResume.ok,
  out: OUT
}, null, 2));
await pool.end().catch(() => {});
process.exit(ok ? 0 : 1);
