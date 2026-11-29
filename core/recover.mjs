// OWNER: FACTORY
// M4 S3 · 崩溃重放（S0）原生实现——把 core/main-agent-loop.mjs 的 recoverInterrupted 从 router 运行路径摘出。
//
// 语义与旧实现逐条对齐（core/main-agent-loop.mjs#recoverInterrupted）：
//   · manager 自己的任务不动；
//   · CLAIMED + in_progress 的任务回到 pending / UNCLAIMED，部分结果留档到 task.recovery[]（不丢历史）；
//   · 续派 running 态复位（followup.state = undefined），让新一轮可被重新判定为 followup-ready。
// 判定候选与 core/readiness.mjs#recoverableTasks 同源（in_progress 且无活跃执行），此处再叠 claims 骨态判定。
// 双轨：ROUTER_RECOVER=replay 时启用（旧 Router 语义），否则沿用「中断即判失败」的旧默认。
import { isRecoverable, normalizeClaimState } from './claims.mjs';
import { recoverableTasks } from './readiness.mjs';

const nowIso = () => new Date().toISOString();

/**
 * @param {{ tasks: object[], updateTask: Function }} board
 * @param {{ by?: string, at?: string, activeTaskIds?: Iterable<string> }} [opts]
 * @returns {{ recovered: {id:string,title:string,preserved_result:string|null}[], followups: string[] }}
 */
export function recoverInterrupted(board, { by = 'S0-replay', at = nowIso(), activeTaskIds = [] } = {}) {
  const recovered = [];
  const followups = [];
  for (const task of [...(board.tasks || [])]) {
    if (task.assignee === 'manager') continue;
    if (isRecoverable(task)) {
      const preserved = task.result ?? null;
      const entry = { at, by, from: normalizeClaimState(task), preserved_result: preserved };
      board.updateTask(task.id, {
        status: 'pending',
        claim_state: 'UNCLAIMED',
        checkout_run_id: null,
        execution_run_id: null,
        result: null,
        reported: null,
        followup: null,
        recovery: [...(task.recovery || []), entry],
        recovery_count: (task.recovery_count || 0) + 1,
        recovered_from: 'in_progress',
        recovered_at: at
      }, by);
      recovered.push({ id: task.id, title: task.title, preserved_result: preserved });
    } else if (task.followup?.state === 'running') {
      board.updateTask(task.id, { followup: { ...task.followup, state: undefined } }, by);
      followups.push(task.id);
    }
  }
  return { recovered, followups };
}

/**
 * 重放候选（只读，供日志/验收核对）：与 recoverInterrupted 的处置面必须一致。
 * @returns {{ recover: string[], followup_reset: string[], candidates: string[] }}
 */
export function recoveryPreview(board, { activeTaskIds = [] } = {}) {
  const recover = (board.tasks || [])
    .filter(t => t.assignee !== 'manager' && isRecoverable(t))
    .map(t => t.id);
  const followup_reset = (board.tasks || [])
    .filter(t => t.assignee !== 'manager' && !isRecoverable(t) && t.followup?.state === 'running')
    .map(t => t.id);
  const candidates = recoverableTasks({ tasks: board.tasks || [], activeTaskIds }).map(c => c.task_id);
  return { recover, followup_reset, candidates };
}
