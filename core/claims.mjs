// OWNER: FACTORY
// S0 并表 · Claims 五态归一（单表投影，不另起状态文件）
// 参考 ARCH_v2 §S0：UNCLAIMED → CLAIMED → STEALABLE → HANDED_OFF → COMPLETED。
// 设计约束：task.status 仍是运行时皮（上游 Board / Scheduler 依赖 pending/in_progress/done/failed），
// claim_state 是同一张表内的骨；display_status 是只读投影，不写回。
export const CLAIM_STATES = Object.freeze(['UNCLAIMED', 'CLAIMED', 'STEALABLE', 'HANDED_OFF', 'COMPLETED']);

/** 由 runtime status 推导 claims 骨态（failed 归 UNCLAIMED：可被重新认领） */
export function claimStateOf(status) {
  switch (String(status || '')) {
    case 'in_progress': return 'CLAIMED';
    case 'done': return 'COMPLETED';
    case 'pending': return 'UNCLAIMED';
    case 'failed': return 'UNCLAIMED';
    case 'stalled': return 'STEALABLE';
    case 'handed_off': return 'HANDED_OFF';
    default: return 'UNCLAIMED';
  }
}

/** 五态 + 皮态合法性：STEALABLE/HANDED_OFF 是显式骨态；其余以运行时 status 为准（防陈旧投影） */
export function normalizeClaimState(task = {}) {
  const declared = String(task.claim_state || '').toUpperCase();
  if (declared === 'STEALABLE' || declared === 'HANDED_OFF') return declared;
  return claimStateOf(task.status);
}

/** 只读展示投影（人类面板 / API 用；不改库） */
export function displayStatus(task = {}) {
  const claim = normalizeClaimState(task);
  if (claim === 'COMPLETED') return 'completed';
  if (claim === 'STEALABLE') return 'stalled';
  if (claim === 'HANDED_OFF') return 'handed_off';
  if (claim === 'CLAIMED') return 'running';
  return 'queued';
}

/** 崩溃重放候选：已被认领且仍在执行的任务 */
export function isRecoverable(task = {}) {
  return normalizeClaimState(task) === 'CLAIMED' && task.status === 'in_progress';
}

/** 双锁列（paperclip 语义）：checkout 由调度器持有，execution 由执行会话持有 */
export function locksOf(task = {}) {
  return { checkout_run_id: task.checkout_run_id || null, execution_run_id: task.execution_run_id || null };
}
