// P1 · 双锁 checkout + facts→decision 纯函数准入（M2）。
// Derived from paperclip@629281b1 server/src/modules/execution-admission (MIT); rewritten for Alma.
//
// 机制来源语义（对照 629281b1）：准入是「事实 → 判定」纯函数（domain/admission.ts、domain/policy.ts），
// 判定失败给 typed error code；checkout 双锁防并发（adapters/postgres.ts 的 lockAdmissionProjects
// 用全局锁序防竞争——单写者收敛后本仓降级为文件锁，语义保持：后到者拿明确错误码、不静默排队）。
//
// 纪律：15 错误码字面量以 core/tool-contract.mjs 冻结值为准（G7 只增不改）；
// 本文件只实现「事实 → 哪个码」的确定性映射，判定顺序写死（表驱动可测）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { P1_ERROR_CODES } from './tool-contract.mjs';

const CODES = Object.freeze(Object.fromEntries(P1_ERROR_CODES.map(c => [c, c])));

/** 准入档位开关：ROUTER_ADMISSION=legacy（旁路旧准入）| table（默认，表驱动新准入）。 */
export function admissionMode(env = process.env) {
  const raw = String(env.ROUTER_ADMISSION ?? '').trim().toLowerCase();
  if (!raw || raw === 'table') return 'table';
  if (raw === 'legacy') return 'legacy';
  throw new Error(`ROUTER_ADMISSION 只能是 table 或 legacy（收到 "${raw}"）`);
}

const deny = (code, detail) => ({ ok: false, decision: 'deny', code, detail });

/**
 * facts→decision 纯函数（无 IO、无时钟；判定顺序 = 码表顺序，先基础后策略）。
 * @param {object} facts 事实包：
 *   task: {id?, status?} | null
 *   assignee: string|null, roster: string[]
 *   dependencies: [{id, status}]
 *   concurrency: {running, limit} | null
 *   permission: {requested, ceiling} | null   （requested ≤ ceiling 才放行，R2 单调语义）
 *   guardBlocked: boolean
 *   budget: {remaining: number} | null
 *   leaseHeld: boolean
 *   workspaceDirty: boolean
 *   planGraph: {valid: boolean} | null
 *   verification: {command: string|null} | null
 *   idempotency: {key: string|null, seen: string[]} | null
 * @returns {{ok:true, decision:'admit'} | {ok:false, decision:'deny', code, detail}}
 */
export function decideAdmission(facts = {}) {
  const { task, assignee = null, roster = [], dependencies = [], concurrency = null,
    permission = null, guardBlocked = false, budget = null, leaseHeld = false,
    workspaceDirty = false, planGraph = null, verification = null, idempotency = null } = facts;

  if (!task) return deny(CODES.ADMISSION_DENIED_UNKNOWN_TASK, 'facts.task 缺失');
  if (task.status !== 'pending') return deny(CODES.ADMISSION_DENIED_TASK_NOT_PENDING, `task.status=${task.status}`);
  if (!assignee) return deny(CODES.ADMISSION_DENIED_UNKNOWN_ASSIGNEE, 'assignee 缺失');
  if (!roster.includes(assignee)) return deny(CODES.ADMISSION_DENIED_UNKNOWN_ASSIGNEE, `assignee "${assignee}" 不在花名册`);
  if (task.assignee && task.assignee !== assignee) return deny(CODES.ADMISSION_DENIED_ROSTER_MISMATCH, `任务归属 ${task.assignee} ≠ 请求席位 ${assignee}`);

  const unmet = dependencies.filter(d => d.status !== 'done' && d.status !== 'failed');
  if (unmet.length) return deny(CODES.ADMISSION_DENIED_DEPENDENCY_UNMET, `依赖未完成: ${unmet.map(d => d.id).join(',')}`);
  const failed = dependencies.filter(d => d.status === 'failed');
  if (failed.length) return deny(CODES.ADMISSION_DENIED_DEPENDENCY_FAILED, `依赖失败: ${failed.map(d => d.id).join(',')}`);

  if (concurrency && concurrency.limit != null && concurrency.running >= concurrency.limit) {
    return deny(CODES.ADMISSION_DENIED_CONCURRENCY_EXCEEDED, `并发 ${concurrency.running} ≥ 上限 ${concurrency.limit}`);
  }
  if (permission && permission.requested > permission.ceiling) {
    return deny(CODES.ADMISSION_DENIED_PERMISSION_CEILING, `请求 ${permission.requested} 超过 ceiling ${permission.ceiling}`);
  }
  if (guardBlocked) return deny(CODES.ADMISSION_DENIED_GUARD_BLOCKED, 'guard 熔断中');
  if (budget && !(budget.remaining > 0)) return deny(CODES.ADMISSION_DENIED_BUDGET_EXHAUSTED, `预算剩余 ${budget.remaining}`);
  if (leaseHeld) return deny(CODES.ADMISSION_DENIED_LEASE_HELD, '租约被占');
  if (workspaceDirty) return deny(CODES.ADMISSION_DENIED_WORKSPACE_DIRTY, 'workspace 不干净');
  if (planGraph && planGraph.valid === false) return deny(CODES.ADMISSION_DENIED_PLAN_GRAPH_INVALID, planGraph.reason || '计划图不变量不过（C2）');
  if (verification && !verification.command) return deny(CODES.ADMISSION_DENIED_VERIFICATION_MISSING, '缺 verification_command（C3）');
  if (idempotency && idempotency.key && (idempotency.seen || []).includes(idempotency.key)) {
    return deny(CODES.ADMISSION_DENIED_IDEMPOTENCY_DUPLICATE, `幂等键重复: ${idempotency.key}`);
  }
  return { ok: true, decision: 'admit' };
}

/** 带档位开关的入口：legacy = 旁路放行（回滚总表 ROUTER_ADMISSION=legacy）。 */
export function admit(facts, env = process.env) {
  if (admissionMode(env) === 'legacy') return { ok: true, decision: 'legacy-bypass' };
  return decideAdmission(facts);
}

/**
 * 双锁 checkout（防多 CLI 并发）：checkout 锁（调度侧）与 execution 锁（会话侧）分开。
 * 文件锁 + 原子 rename；后到者拿 ADMISSION_DENIED_LEASE_HELD（明确错误码，不静默排队）；
 * 过期锁（TTL，缺省 10 分钟 = R4 宽限同口径）可被 reapExpired 回收。
 */
export function createCheckoutLocks({ dir, ttlMs = 10 * 60 * 1000, clock = () => new Date() } = {}) {
  const lockFile = (taskId, kind) => path.join(dir, `${taskId}.${kind}.lock.json`);
  const readHolder = file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const acquire = (taskId, runId, kind) => {
    if (!taskId || !runId) return { ok: false, code: CODES.ADMISSION_DENIED_UNKNOWN_TASK, detail: 'taskId/runId 必填' };
    fs.mkdirSync(dir, { recursive: true });
    const file = lockFile(taskId, kind);
    const holder = readHolder(file);
    if (holder && holder.run_id !== runId && (clock().getTime() - Date.parse(holder.at)) < ttlMs) {
      return { ok: false, code: CODES.ADMISSION_DENIED_LEASE_HELD, detail: `${kind} 锁被 ${holder.run_id} 持有`, holder };
    }
    const record = { task_id: taskId, run_id: runId, kind, at: clock().toISOString() };
    const tmp = `${file}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, file); // 同 run 重入 = 幂等覆盖
    return { ok: true, code: null, holder: record };
  };
  const release = (taskId, runId, kind) => {
    const file = lockFile(taskId, kind);
    const holder = readHolder(file);
    if (!holder) return { ok: true, released: false };
    if (holder.run_id !== runId) return { ok: false, code: CODES.ADMISSION_DENIED_LEASE_HELD, detail: `${kind} 锁非本 run 持有` };
    try { fs.unlinkSync(file); } catch { /* 已释放 */ }
    return { ok: true, released: true };
  };
  return {
    acquireCheckout: (taskId, runId) => acquire(taskId, runId, 'checkout'),
    releaseCheckout: (taskId, runId) => release(taskId, runId, 'checkout'),
    acquireExecution: (taskId, runId) => acquire(taskId, runId, 'execution'),
    releaseExecution: (taskId, runId) => release(taskId, runId, 'execution'),
    /** 过期回收：TTL 外的锁删除（返回回收清单）。 */
    reapExpired() {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch { return []; }
      const reaped = [];
      for (const name of entries) {
        if (!name.endsWith('.lock.json')) continue;
        const holder = readHolder(path.join(dir, name));
        if (holder && (clock().getTime() - Date.parse(holder.at)) >= ttlMs) {
          try { fs.unlinkSync(path.join(dir, name)); reaped.push({ task_id: holder.task_id, kind: holder.kind, run_id: holder.run_id }); } catch { /* 并发回收 */ }
        }
      }
      return reaped;
    }
  };
}
