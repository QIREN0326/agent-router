// OWNER: FACTORY
// R3 治理原语（3 盒并入）：
//   ① 账本 Ledger：每次治理判定都落账；monitor=只记不拦，enforce=照记并拦（两档可切，默认 monitor）；
//   ② 双轨审批 ApprovalRegistry：工具调用需批准 token；旧批准路径（无/过期/已用/范围不符）真拒绝；
//   ③ 工具网关 ToolGateway：dispatch/Bash/普通工具统一收口，按类计费，预算耗尽 → 硬停（拒绝 + run 终态）；
//   ④ 中断原语 InterruptController：策略命中 → 中断 + 现场保留（任务板/事件不动）→ 人工裁决 → 恢复继续。
//
// 设计约束：
//   - 判定路径（authorize/guardToolCall）是同步纯内存的，DB 落账 fail-open（异步队列，写失败只告警）；
//   - 没有"跳过审批"的分支：enforce 下唯一放行方式是有效且未用尽的批准 token；
//   - 中断记录与 run 状态可落 PG，进程重启后仍可裁决/恢复（load* 系列）。
import crypto from 'node:crypto';

export const GOVERNANCE_MODES = Object.freeze(['monitor', 'enforce']);
export const DEFAULT_COSTS = Object.freeze({ dispatch: 5, bash: 2, tool: 1 });
export const DISPATCH_TOOLS = new Set(['create_task', 'followup_task', 'cancel_task', 'finish_run']);
export const BASH_TOOLS = new Set(['bash', 'shell', 'exec', 'run_command']);

export function governanceMode(env = process.env) {
  const m = String(env?.ROUTER_GOVERNANCE_MODE || 'monitor').trim().toLowerCase();
  return GOVERNANCE_MODES.includes(m) ? m : 'monitor';
}

export function toolClass(name) {
  if (DISPATCH_TOOLS.has(name)) return 'dispatch';
  if (BASH_TOOLS.has(name)) return 'bash';
  return 'tool';
}

const nowIso = () => new Date().toISOString();
const ticketId = id => {
  if (id == null) return null;
  const n = Number(String(id).startsWith('T') ? String(id).slice(1) : id);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export class GovernanceDeniedError extends Error {
  constructor(verdict) {
    super(`治理拒绝（${verdict.reason}）`);
    this.name = 'GovernanceDeniedError';
    this.code = 'GOVERNANCE_DENIED';
    this.verdict = verdict;
  }
}

export class PolicyViolationError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'PolicyViolationError';
    this.code = 'POLICY_VIOLATION';
    this.detail = detail;
  }
}

/** ① 账本：只追加，不修改历史。 */
export class Ledger {
  constructor({ mode = 'monitor' } = {}) {
    this.mode = mode;
    this.seq = 0;
    this.entries = [];
    this.stats = { recorded: 0, allowed: 0, denied: 0, interrupted: 0, resumed: 0, monitorPass: 0 };
  }

  record(entry = {}) {
    const row = {
      seq: ++this.seq,
      at: nowIso(),
      mode: entry.mode || this.mode,
      eventType: entry.eventType || 'gov:call',
      runId: entry.runId ?? null,
      taskId: entry.taskId ?? null,
      caller: entry.caller ?? null,
      tool: entry.tool ?? null,
      toolClass: entry.toolClass ?? null,
      decision: entry.decision ?? 'recorded',
      allowed: !!entry.allowed,
      cost: Number(entry.cost) || 0,
      remaining: entry.remaining === undefined ? null : entry.remaining,
      approvalId: entry.approvalId ?? null,
      reason: entry.reason ?? null,
      extra: entry.extra ?? null
    };
    this.entries.push(row);
    this.stats.recorded++;
    if (row.allowed) this.stats.allowed++; else this.stats.denied++;
    if (row.decision === 'monitor:pass') this.stats.monitorPass++;
    if (row.decision === 'interrupted') this.stats.interrupted++;
    if (row.decision === 'resumed') this.stats.resumed++;
    return row;
  }

  byRun(runId) { return this.entries.filter(e => e.runId === runId); }
  byTask(taskId) { return this.entries.filter(e => String(e.taskId) === String(taskId)); }
}

/** ② 双轨审批：批准 token 有范围（run/task/tool）、次数上限、TTL；旧批准路径一律真拒绝。 */
export class ApprovalRegistry {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.tokens = new Map();
    this.stats = { issued: 0, verified: 0, denied: 0, consumed: 0 };
  }

  issue({ tool = null, taskId = null, runId = null, by = 'human', note = '', ttlMs = 15 * 60 * 1000, maxUses = 1 } = {}) {
    const token = `apv_${crypto.randomBytes(12).toString('hex')}`;
    const rec = {
      token, tool, taskId: taskId == null ? null : String(taskId), runId,
      by: String(by), note, issuedAt: this.now(), expiresAt: this.now() + Math.max(1000, Number(ttlMs) || 0),
      maxUses: Math.max(1, Number(maxUses) || 1), uses: 0, revoked: false
    };
    this.tokens.set(token, rec);
    this.stats.issued++;
    return { token, approval: this.#public(rec) };
  }

  #public(r) {
    return {
      id: r.token.slice(0, 12), tool: r.tool, taskId: r.taskId, runId: r.runId,
      by: r.by, note: r.note, uses: r.uses, maxUses: r.maxUses, revoked: r.revoked,
      issuedAt: new Date(r.issuedAt).toISOString(), expiresAt: new Date(r.expiresAt).toISOString()
    };
  }

  /** 校验并消费一次使用额度；scope 不符/过期/已用尽/已撤销 → ok:false + 明确 reason。 */
  verify({ token, tool = null, taskId = null, runId = null } = {}) {
    this.stats.verified++;
    const deny = reason => {
      this.stats.denied++;
      return { ok: false, reason, approval: token ? this.#publicSafe(token) : null };
    };
    if (!token) return deny('missing-approval-token');
    const rec = this.tokens.get(String(token));
    if (!rec) return deny('unknown-approval-token');
    if (rec.revoked) return deny('revoked-approval-token');
    if (this.now() > rec.expiresAt) return deny('expired-approval-token');
    if (rec.uses >= rec.maxUses) return deny('consumed-approval-token');
    if (rec.tool && tool && rec.tool !== tool) return deny(`scope-mismatch-tool:${rec.tool}`);
    if (rec.taskId && taskId != null && rec.taskId !== String(taskId)) return deny(`scope-mismatch-task:${rec.taskId}`);
    if (rec.runId && runId && rec.runId !== runId) return deny(`scope-mismatch-run:${rec.runId}`);
    rec.uses++;
    this.stats.consumed++;
    return { ok: true, reason: 'approved', approval: this.#public(rec) };
  }

  #publicSafe(token) {
    const r = this.tokens.get(String(token));
    return r ? this.#public(r) : null;
  }

  revoke(token) {
    const rec = this.tokens.get(String(token));
    if (!rec) return { ok: false, reason: 'unknown-approval-token' };
    rec.revoked = true;
    return { ok: true, approval: this.#public(rec) };
  }

  list() { return [...this.tokens.values()].map(r => this.#public(r)); }
}

/** ③ 预算簿：每个 run 一条；enforce 下超额 → 硬停（run.state=HALTED），monitor 下只记。 */
export class BudgetBook {
  constructor({ mode = 'monitor' } = {}) {
    this.mode = mode;
    this.runs = new Map();
  }

  open({ runId, taskId = null, limit = Infinity } = {}) {
    if (!runId) throw new Error('BudgetBook.open 需要 runId');
    const row = {
      runId: String(runId), taskId: taskId == null ? null : String(taskId),
      limit: Number.isFinite(Number(limit)) ? Number(limit) : Infinity,
      spent: 0, state: 'RUNNING', reason: null, openedAt: nowIso(), updatedAt: nowIso()
    };
    this.runs.set(row.runId, row);
    return this.#public(row);
  }

  #public(r) { return { ...r }; }

  get(runId) {
    const r = this.runs.get(String(runId));
    return r ? this.#public(r) : null;
  }

  remaining(runId) {
    const r = this.runs.get(String(runId));
    return r ? r.limit - r.spent : null;
  }

  /** 扣费（同步）。返回 {ok, over, spent, limit, remaining, state}。 */
  charge({ runId, units = 0 } = {}) {
    const r = this.runs.get(String(runId));
    if (!r) return { ok: false, reason: 'unknown-run', runId: String(runId) };
    if (r.state !== 'RUNNING') return { ok: false, reason: `run-${r.state.toLowerCase()}`, state: r.state, remaining: r.limit - r.spent };
    const cost = Math.max(0, Number(units) || 0);
    const over = Number.isFinite(r.limit) && r.spent + cost > r.limit;
    if (over && this.mode === 'enforce') {
      r.state = 'HALTED';
      r.reason = `budget-exhausted:${r.spent}+${cost}>${r.limit}`;
      r.updatedAt = nowIso();
      return { ok: false, over: true, spent: r.spent, limit: r.limit, remaining: r.limit - r.spent, state: r.state, reason: r.reason };
    }
    r.spent += cost;
    r.updatedAt = nowIso();
    return { ok: true, over, spent: r.spent, limit: r.limit, remaining: r.limit - r.spent, state: r.state };
  }

  topUp({ runId, units = 0, by = 'human' } = {}) {
    const r = this.runs.get(String(runId));
    if (!r) return { ok: false, reason: 'unknown-run' };
    if (Number.isFinite(r.limit)) r.limit += Math.max(0, Number(units) || 0);
    if (r.state === 'HALTED') { r.state = 'RUNNING'; r.reason = null; }
    r.updatedAt = nowIso();
    return { ok: true, ...this.#public(r), by };
  }

  halt({ runId, reason = 'policy' } = {}) {
    const r = this.runs.get(String(runId));
    if (!r) return { ok: false, reason: 'unknown-run' };
    r.state = 'HALTED';
    r.reason = String(reason);
    r.updatedAt = nowIso();
    return { ok: true, ...this.#public(r) };
  }

  list() { return [...this.runs.values()].map(r => this.#public(r)); }
}

/**
 * ④ 中断原语：策略命中 → 中断（现场 = 任务板快照 + 事件位点 + 待执行调用）。
 *    恢复只走一条路：human adjudicate(resume) → resume()；未裁决/裁决 abort 一律拒绝恢复。
 */
export class InterruptController {
  constructor({ mode = 'monitor', now = () => Date.now() } = {}) {
    this.mode = mode;
    this.now = now;
    this.seq = 0;
    this.records = new Map();
  }

  interrupt({ runId, taskId = null, reason, policy = {}, scene = {}, pending = [] } = {}) {
    if (!runId) throw new Error('interrupt 需要 runId');
    if (!reason) throw new Error('interrupt 需要 reason');
    const id = `int_${++this.seq}_${crypto.randomBytes(3).toString('hex')}`;
    const rec = {
      id, runId: String(runId), taskId: taskId == null ? null : String(taskId),
      state: 'INTERRUPTED', reason: String(reason), policy, scene,
      pending: Array.isArray(pending) ? pending : [pending],
      adjudication: null, createdAt: nowIso(), updatedAt: nowIso(), resumedAt: null, results: null
    };
    this.records.set(id, rec);
    return this.#public(rec);
  }

  #public(r) { return JSON.parse(JSON.stringify(r)); }

  get(id) { const r = this.records.get(String(id)); return r ? this.#public(r) : null; }
  list() { return [...this.records.values()].map(r => this.#public(r)); }
  /** 进程重启后从 PG 记录恢复（state/adjudication/results 原样回填）。 */
  restore(rec = {}) {
    if (!rec?.id) throw new Error('restore 需要完整中断记录');
    this.records.set(String(rec.id), {
      id: rec.id, runId: rec.run_id ?? rec.runId, taskId: rec.task_id != null ? String(rec.task_id) : (rec.taskId ?? null),
      state: rec.state, reason: rec.reason, policy: rec.policy || {}, scene: rec.scene || {},
      pending: rec.pending || [], adjudication: rec.adjudication || null,
      createdAt: rec.created_at ?? rec.createdAt, updatedAt: rec.updated_at ?? rec.updatedAt,
      resumedAt: rec.resumed_at ?? rec.resumedAt ?? null, results: rec.results || null
    });
    return this.get(rec.id);
  }
  pendingFor(runId) { return [...this.records.values()].filter(r => r.runId === String(runId) && r.state !== 'RESUMED' && r.state !== 'ABORTED').map(r => this.#public(r)); }

  /** 人工裁决：actor 必填；decision=resume|abort。 */
  adjudicate(id, { actor, decision, note = '', topUp = 0 } = {}) {
    const r = this.records.get(String(id));
    if (!r) return { ok: false, reason: 'unknown-interrupt' };
    if (!actor) return { ok: false, reason: 'missing-human-actor' };
    if (!['resume', 'abort'].includes(decision)) return { ok: false, reason: 'decision-must-be-resume-or-abort' };
    if (r.state !== 'INTERRUPTED') return { ok: false, reason: `already-${r.state.toLowerCase()}` };
    r.adjudication = { actor: String(actor), decision, note, topUp: Number(topUp) || 0, at: nowIso() };
    r.state = decision === 'resume' ? 'ADJUDICATED' : 'ABORTED';
    r.updatedAt = nowIso();
    return { ok: true, interrupt: this.#public(r) };
  }

  /** 恢复：只接受已裁决 resume 的记录；exec 逐条执行 pending（同步/异步均可），现场不清空。 */
  async resume(id, { exec } = {}) {
    const r = this.records.get(String(id));
    if (!r) throw new PolicyViolationError('未知中断记录', { id });
    if (r.state === 'RESUMED') return { ok: true, already: true, interrupt: this.#public(r) };
    if (r.state !== 'ADJUDICATED' || !r.adjudication) throw new PolicyViolationError('中断未获人工裁决，禁止恢复', { id, state: r.state });
    if (r.adjudication.decision !== 'resume') throw new PolicyViolationError('人工裁决为 abort，禁止恢复', { id });
    if (typeof exec !== 'function') throw new PolicyViolationError('resume 需要 exec 执行器', { id });
    const results = [];
    for (const call of r.pending) {
      // 恢复执行不再二次扣除预算（裁决时可 topUp），但仍逐条记录结果与异常
      try { results.push({ ok: true, call, value: await exec(call) }); }
      catch (e) { results.push({ ok: false, call, error: e?.message || String(e) }); }
    }
    r.results = results;
    r.state = 'RESUMED';
    r.resumedAt = nowIso();
    r.updatedAt = nowIso();
    return { ok: true, interrupt: this.#public(r), results };
  }
}

/**
 * 工具网关：统一的 authorize 入口（同步判定）+ 可选 DB 落账（fail-open）。
 * 子代理工具调用经 rpc.handle → callTool 时，ctx.governance = gateway.bindRun(...) 即完成收口。
 */
export class ToolGateway {
  constructor({
    mode = governanceMode(), ledger = null, approvals = null, budgets = null, interrupts = null,
    costs = DEFAULT_COSTS, store = null, onHalt = null, logger = console.error, now = () => Date.now()
  } = {}) {
    this.mode = GOVERNANCE_MODES.includes(mode) ? mode : 'monitor';
    this.ledger = ledger || new Ledger({ mode: this.mode });
    this.approvals = approvals || new ApprovalRegistry({ now });
    this.budgets = budgets || new BudgetBook({ mode: this.mode });
    this.interrupts = interrupts || new InterruptController({ mode: this.mode });
    this.costs = { ...DEFAULT_COSTS, ...(costs || {}) };
    this.store = store;
    this.onHalt = onHalt;
    this.logger = logger;
    this.pendingWrites = [];
    this.now = now;
    this.scenes = new Map(); // runId → 场景快照函数（中断时取现场）
  }

  get enforcing() { return this.mode === 'enforce'; }

  /** 绑定 run 的执行场景（中断时调用，产出「现场保留」快照）。 */
  bindScene(runId, sceneFn) { this.scenes.set(String(runId), sceneFn); return this; }

  openRun({ runId, taskId = null, budget = Infinity } = {}) {
    return this.budgets.open({ runId, taskId, limit: budget });
  }

  costOf(tool) { const k = toolClass(tool); return { toolClass: k, cost: Number(this.costs[k]) || 0 }; }

  #sceneFor(runId) {
    const fn = this.scenes.get(String(runId));
    if (typeof fn !== 'function') return {};
    try { return fn(); } catch (e) { return { sceneError: e?.message || String(e) }; }
  }

  #persist(entry) {
    if (!this.store) return;
    const p = Promise.resolve()
      .then(() => this.store.append(entry))
      .catch(e => this.logger(`[governance] 落账失败（fail-open）: ${e?.message || e}`));
    this.pendingWrites.push(p);
  }

  #persistInterrupt(rec) {
    if (!this.store || typeof this.store.saveInterrupt !== 'function') return;
    const p = Promise.resolve().then(() => this.store.saveInterrupt(rec))
      .catch(e => this.logger(`[governance] 中断落盘失败（fail-open）: ${e?.message || e}`));
    this.pendingWrites.push(p);
  }

  /**
   * 同步判定：审批 → 预算。返回 {allow, decision, reason, ...}；任何拒绝都已在账本留痕。
   * monitor：永不拦（decision=monitor:*），但账照记。
   */
  authorize({ runId, taskId = null, caller = null, tool, args = {}, approvalToken = null } = {}) {
    const run = this.budgets.get(runId);
    if (!run) {
      const verdict = { allow: false, decision: 'denied:unknown-run', reason: `unknown-run:${runId}`, runId, tool };
      this.ledger.record({ ...verdict, caller, eventType: 'gov:call' });
      return verdict;
    }
    const { toolClass: cls, cost } = this.costOf(tool);
    const approval = this.approvals.verify({ token: approvalToken, tool, taskId: run.taskId ?? taskId, runId });
    const approvalId = approval.approval?.id ?? null;

    if (!approval.ok && this.enforcing) {
      const row = this.ledger.record({
        runId, taskId: run.taskId ?? taskId, caller, tool, toolClass: cls, cost: 0, remaining: this.budgets.remaining(runId),
        decision: 'denied:approval', allowed: false,
        approvalId, reason: approval.reason, eventType: 'gov:call'
      });
      this.#persist(row);
      return { allow: false, decision: row.decision, reason: approval.reason, approvalId, runId, tool, toolClass: cls, cost };
    }

    const charge = this.budgets.charge({ runId, units: cost });
    const runNow = this.budgets.get(runId);
    const budgetMeta = { runState: runNow.state, budgetLimit: Number.isFinite(runNow.limit) ? runNow.limit : null, spent: runNow.spent };
    if (!charge.ok) {
      if (charge.over && this.enforcing) {
        // 硬停：拒绝本次调用 + run 终态 HALTED + 中断现场（可人工裁决恢复）
        const scene = this.#sceneFor(runId);
        const pending = [{ runId, taskId: run.taskId ?? taskId, caller, tool, args, cost, at: nowIso() }];
        const intRec = this.interrupts.interrupt({ runId, taskId: run.taskId ?? taskId, reason: 'budget-exhausted', policy: { limit: charge.limit, spent: charge.spent, cost }, scene, pending });
        const row = this.ledger.record({
          runId, taskId: run.taskId ?? taskId, caller, tool, toolClass: cls, cost, remaining: charge.remaining,
          decision: 'interrupted', allowed: false, approvalId, reason: `budget-exhausted:${charge.reason}`,
          eventType: 'gov:budget_halted', extra: { interruptId: intRec.id, runState: charge.state, budgetLimit: charge.limit, spent: charge.spent }
        });
        this.#persist(row);
        this.#persist({ ...row, seq: null, eventType: 'gov:interrupted', decision: 'interrupted', extra: { interruptId: intRec.id, policy: intRec.policy, scene: intRec.scene, pending: intRec.pending } });
        this.#persistInterrupt(intRec);
        if (typeof this.onHalt === 'function') {
          try { this.onHalt({ runId, taskId: run.taskId ?? taskId, reason: charge.reason, interrupt: intRec, ledgerSeq: row.seq }); }
          catch (e) { this.logger(`[governance] onHalt 回调失败（fail-open）: ${e?.message || e}`); }
        }
        return { allow: false, decision: 'interrupted', reason: `budget-exhausted:${charge.reason}`, interruptId: intRec.id, runState: charge.state, runId, tool, toolClass: cls, cost, remaining: charge.remaining };
      }
      const row = this.ledger.record({
        runId, taskId: run.taskId ?? taskId, caller, tool, toolClass: cls, cost: 0, remaining: charge.remaining,
        decision: `denied:${charge.reason}`, allowed: false, approvalId, reason: charge.reason, eventType: 'gov:call'
      });
      this.#persist(row);
      return { allow: false, decision: row.decision, reason: charge.reason, runId, tool, toolClass: cls, cost };
    }

    const row = this.ledger.record({
      runId, taskId: run.taskId ?? taskId, caller, tool, toolClass: cls, cost, remaining: charge.remaining,
      decision: this.enforcing ? 'allowed' : 'monitor:pass', allowed: true, approvalId,
      reason: approval.ok ? 'approved' : (this.enforcing ? 'approved' : `monitor-only:${approval.reason}`),
      eventType: 'gov:call', extra: budgetMeta
    });
    this.#persist(row);
    return { allow: true, decision: row.decision, reason: row.reason, approvalId, runId, tool, toolClass: cls, cost, remaining: charge.remaining, ledgerSeq: row.seq };
  }

  /** 记录中断（供外部策略命中时使用，如中间件守卫拦截）。 */
  interruptRun({ runId, reason, policy = {}, pending = [] } = {}) {
    const run = this.budgets.get(runId);
    const intRec = this.interrupts.interrupt({ runId, taskId: run?.taskId ?? null, reason, policy, scene: this.#sceneFor(runId), pending });
    const row = this.ledger.record({ runId, taskId: run?.taskId ?? null, decision: 'interrupted', allowed: false, reason, eventType: 'gov:interrupted', extra: { interruptId: intRec.id } });
    this.#persist(row);
    this.#persistInterrupt(intRec);
    return intRec;
  }

  /** 人工裁决 + 恢复；resume 前自动按裁决 topUp 预算，恢复后账本记 resumed。 */
  async adjudicateAndResume({ interruptId, actor, decision = 'resume', note = '', topUp = 0, exec } = {}) {
    const adj = this.interrupts.adjudicate(interruptId, { actor, decision, note, topUp });
    if (!adj.ok) return { ok: false, ...adj };
    const rec = adj.interrupt;
    this.#persistInterrupt(rec);
    if (decision === 'abort') {
      const abortRow = this.ledger.record({ runId: rec.runId, taskId: rec.taskId, decision: 'adjudicated', allowed: true, reason: `${actor}:${decision}`, eventType: 'gov:adjudicated', extra: { interruptId: rec.id, note } });
      this.#persist(abortRow);
      return { ok: true, aborted: true, interrupt: rec };
    }
    if (topUp > 0) this.budgets.topUp({ runId: rec.runId, units: topUp, by: actor });
    const runNow = this.budgets.get(rec.runId);
    const adjRow = this.ledger.record({
      runId: rec.runId, taskId: rec.taskId, decision: 'adjudicated', allowed: true, reason: `${actor}:${decision}`, eventType: 'gov:adjudicated',
      extra: { interruptId: rec.id, note, runState: runNow?.state, budgetLimit: Number.isFinite(runNow?.limit) ? runNow.limit : null, spent: runNow?.spent }
    });
    this.#persist(adjRow);
    const resumed = await this.interrupts.resume(interruptId, { exec });
    this.#persistInterrupt(resumed.interrupt);
    const run = this.budgets.get(rec.runId);
    const row = this.ledger.record({ runId: rec.runId, taskId: rec.taskId, decision: 'resumed', allowed: true, reason: `resumed:${rec.id}`, eventType: 'gov:resumed', extra: { interruptId: rec.id, results: resumed.results, runState: run?.state, budgetLimit: Number.isFinite(run?.limit) ? run.limit : null, spent: run?.spent } });
    this.#persist(row);
    return { ok: true, ...resumed, ledgerSeq: row.seq };
  }

  /** 工具调用收口（给 tools.mjs 的同步门）：返回 null=放行，对象=拒绝（直接作为工具返回值）。 */
  bindRun({ runId, taskId = null, approvalToken = null } = {}) {
    const gateway = this;
    return {
      mode: this.mode,
      runId,
      taskId,
      guardToolCall({ caller, name, args }) {
        const v = gateway.authorize({ runId, taskId, caller, tool: name, args, approvalToken });
        return v.allow ? null : { error: `governance denied: ${v.reason}`, governance: { decision: v.decision, reason: v.reason, runState: v.runState ?? null, interruptId: v.interruptId ?? null, mode: gateway.mode } };
      },
      recordToolCall({ caller, name, args, result }) {
        const row = gateway.ledger.record({
          runId, taskId, caller, tool: name, toolClass: toolClass(name), cost: 0, remaining: gateway.budgets.remaining(runId),
          decision: result?.error ? 'call:error' : 'call:ok', allowed: !result?.error, eventType: 'gov:call', extra: { args: sanitize(args) }
        });
        gateway.#persist(row);
        return row;
      }
    };
  }

  settle() {
    const n = this.pendingWrites.length;
    return Promise.allSettled(this.pendingWrites).then(() => { this.pendingWrites = []; return { flushed: n }; });
  }

  snapshot() {
    return {
      mode: this.mode,
      ledger: { stats: this.ledger.stats, entries: this.ledger.entries.length },
      budgets: this.budgets.list(),
      approvals: this.approvals.list(),
      interrupts: this.interrupts.list()
    };
  }
}

/** 脱敏：账本里只存参数形状，不落疑似凭证。 */
export function sanitize(value, depth = 0) {
  if (value == null || depth > 5) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(v => sanitize(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(api[_-]?key|secret|passw(or)?d|token|authorization|cookie|credential)/i.test(k)) out[k] = '[REDACTED]';
      else out[k] = sanitize(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 400) return value.slice(0, 400) + '…';
  return value;
}

/** PG 落账适配器（fail-open）：事件写 router_task_events（含预算列），run/中断状态进治理表。 */
export class PgGovernanceStore {
  constructor({ pool = null, connectionString = null, logger = console.error } = {}) {
    if (!pool && !connectionString) throw new Error('PgGovernanceStore 需要 pool 或 connectionString');
    this.logger = logger;
    if (pool) { this.pool = pool; this.owned = false; }
    else { this.pool = null; this.connectionString = connectionString; this.owned = true; }
  }

  async #getPool() {
    if (this.pool) return this.pool;
    const pgPkg = (await import('pg')).default;
    this.pool = new pgPkg.Pool({ connectionString: this.connectionString, max: 2 });
    return this.pool;
  }

  async query(text, params = []) {
    const pool = await this.#getPool();
    return pool.query(text, params);
  }

  /** 幂等 DDL：事件表补预算列 + 治理 run/中断表。 */
  async applySchema() {
    await this.query(`ALTER TABLE router_task_events ADD COLUMN IF NOT EXISTS cost_units INTEGER NOT NULL DEFAULT 0`);
    await this.query(`ALTER TABLE router_task_events ADD COLUMN IF NOT EXISTS budget_remaining INTEGER`);
    await this.query(`ALTER TABLE router_task_events ADD COLUMN IF NOT EXISTS governance_mode TEXT`);
    await this.query(`ALTER TABLE router_task_events ADD COLUMN IF NOT EXISTS approval_id TEXT`);
    await this.query(`ALTER TABLE router_task_events ADD COLUMN IF NOT EXISTS decision TEXT`);
    await this.query(`CREATE TABLE IF NOT EXISTS router_governance_runs (
      run_id TEXT PRIMARY KEY,
      task_id BIGINT,
      state TEXT NOT NULL,
      reason TEXT,
      budget_limit INTEGER,
      spent INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await this.query(`CREATE TABLE IF NOT EXISTS router_governance_interrupts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      task_id BIGINT,
      state TEXT NOT NULL,
      reason TEXT,
      policy JSONB NOT NULL DEFAULT '{}'::jsonb,
      scene JSONB NOT NULL DEFAULT '{}'::jsonb,
      pending JSONB NOT NULL DEFAULT '[]'::jsonb,
      adjudication JSONB,
      results JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    return { ok: true };
  }

  async append(entry) {
    const extra = entry.extra || {};
    await this.query(
      `INSERT INTO router_task_events
         (ticket_id, event_type, actor, payload, cost_units, budget_remaining, governance_mode, approval_id, decision)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9)`,
      [ticketId(entry.taskId), entry.eventType || 'gov:call', entry.caller || 'governance',
        JSON.stringify({ ...extra, tool: entry.tool ?? null, toolClass: entry.toolClass ?? null, reason: entry.reason ?? null, runId: entry.runId ?? null, decision: entry.decision ?? null }),
        Number(entry.cost) || 0,
        entry.remaining === null || entry.remaining === undefined || !Number.isFinite(entry.remaining) ? null : Math.trunc(entry.remaining),
        entry.mode ?? null, entry.approvalId ?? null, entry.decision ?? null]);
    await this.query(
      `INSERT INTO router_governance_runs (run_id, task_id, state, reason, budget_limit, spent)
       VALUES ($1,$2,COALESCE($3,'RUNNING'),$4,$5,COALESCE($6,0))
       ON CONFLICT (run_id) DO UPDATE SET
         state        = COALESCE($3, router_governance_runs.state),
         reason       = COALESCE($4, router_governance_runs.reason),
         budget_limit = COALESCE($5, router_governance_runs.budget_limit),
         spent        = COALESCE($6, router_governance_runs.spent),
         updated_at   = now()`,
      [entry.runId || 'unknown', ticketId(entry.taskId), extra.runState ?? null,
        entry.reason ?? null, extra.budgetLimit ?? null, extra.spent ?? null]);
  }

  async saveInterrupt(rec) {
    await this.query(
      `INSERT INTO router_governance_interrupts (id, run_id, task_id, state, reason, policy, scene, pending, adjudication, results, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,now())
       ON CONFLICT (id) DO UPDATE SET state=EXCLUDED.state, adjudication=EXCLUDED.adjudication,
         results=EXCLUDED.results, updated_at=now()`,
      [rec.id, rec.runId, ticketId(rec.taskId), rec.state, rec.reason, JSON.stringify(rec.policy || {}),
        JSON.stringify(rec.scene || {}), JSON.stringify(rec.pending || []),
        rec.adjudication ? JSON.stringify(rec.adjudication) : null,
        rec.results ? JSON.stringify(rec.results) : null]);
  }

  async readRunEvents(runId) {
    const { rows } = await this.query(
      `SELECT seq, ticket_id, event_type, decision, cost_units, budget_remaining, governance_mode, approval_id, payload, created_at
         FROM router_task_events WHERE payload->>'runId' = $1 ORDER BY seq`, [String(runId)]);
    return rows;
  }

  async readInterrupt(id) {
    const { rows } = await this.query('SELECT * FROM router_governance_interrupts WHERE id=$1', [id]);
    return rows[0] || null;
  }

  async close() { if (this.owned && this.pool) await this.pool.end().catch(() => {}); }
}
