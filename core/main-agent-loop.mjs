// OWNER: FACTORY
// S-MAIN 主代理循环（R1）：拆解 → 建单 → 派发 → 收割合并 → 回聊。
// 与 router.mjs 的分工：router.mjs 负责进程/会话/工具面；本模块负责「一条链」的可测试语义，
// 并承载 S0 崩溃重放（recoverInterrupted）——重启后从任务板（S0 投影）恢复，而不是把在跑任务一律判死。
import { claimStateOf, normalizeClaimState, displayStatus, isRecoverable, locksOf } from './claims.mjs';

export { claimStateOf, normalizeClaimState, displayStatus, isRecoverable, locksOf };

const shortId = () => Math.random().toString(36).slice(2, 8);
const nowIso = () => new Date().toISOString();

/** 拆解：编号行 / 换行 / 分号；单句则一单。保持确定性（不依赖 LLM 也能测）。 */
export function decomposeGoal(goal, { maxTasks = 8 } = {}) {
  const text = String(goal || '').trim();
  if (!text) return [];
  let parts = text.split(/\r?\n+/).map(s => s.trim()).filter(Boolean);
  if (parts.length === 1) parts = text.split(/[；;]+/).map(s => s.trim()).filter(Boolean);
  if (parts.length === 1) parts = [text];
  return parts.slice(0, maxTasks).map((line, i) => {
    const title = line.replace(/^\s*(?:\d+[.)、]|[-*])\s*/, '').trim();
    return { title: title.slice(0, 80), spec: title, seq: i + 1 };
  });
}

/**
 * 崩溃重放：CLAIMED + in_progress 的任务回到 UNCLAIMED/pending；
 * 已产出的部分结果保留在 task.recovery[]，最终结果由重跑后的收割覆盖（不丢历史）。
 * 续派 running 态同样复位。返回 { recovered, followups } 供日志/验收。
 */
export function recoverInterrupted(board, { by = 'S0-replay', at = nowIso() } = {}) {
  const recovered = [];
  const followups = [];
  for (const task of [...(board.tasks || [])]) {
    if (task.assignee === 'manager') continue;
    if (isRecoverable(task)) {
      const preserved = task.result ?? null;
      const entry = { at, by, from: normalizeClaimState(task), preserved_result: preserved };
      const patch = {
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
      };
      board.updateTask(task.id, patch, by);
      recovered.push({ id: task.id, title: task.title, preserved_result: preserved });
    } else if (task.followup?.state === 'running') {
      board.updateTask(task.id, { followup: { ...task.followup, state: undefined } }, by);
      followups.push(task.id);
    }
  }
  return { recovered, followups };
}

/**
 * 主代理循环（可注入 LLM/计划器；默认确定性拆解）。
 * @param {object} opts
 * @param {object} opts.board     Board（同步 API；内存板是调度器视图，PG 板是同形状异步实现）
 * @param {object} [opts.scheduler] Scheduler 实例（提供 active/idle 与 runTask）
 * @param {Function} [opts.planner] async (goal) => [{title, spec, assignee}]
 * @param {Function} [opts.chat]    async (text) => 回聊（注入 mainSession.send 或记录器）
 * @param {Function} [opts.logger]
 */
export class MainAgentLoop {
  constructor({ board, scheduler = null, planner = null, chat = null, logger = () => {} } = {}) {
    if (!board) throw new Error('MainAgentLoop 需要 board');
    this.board = board;
    this.scheduler = scheduler;
    this.planner = planner;
    this.chatSink = chat;
    this.logger = logger;
    this.loopKey = null;
  }

  async plan(goal) {
    if (this.planner) return await this.planner(goal);
    return decomposeGoal(goal);
  }

  /** 建单（幂等：同一 loopKey 下同标题不重复建） */
  async dispatch(goal, { assignee = 'auto', session = null } = {}) {
    const steps = await this.plan(goal);
    if (!steps.length) return [];
    this.loopKey = this.loopKey || `loop-${shortId()}`;
    const existing = (this.board.tasks || []).filter(t => t.loop_key === this.loopKey);
    const created = [];
    for (const step of steps) {
      const hit = existing.find(t => t.title === step.title);
      if (hit) { created.push(hit); continue; }
      const task = this.board.createTask({
        title: step.title,
        spec: step.spec ?? step.title,
        assignee: step.assignee || assignee,
        blocked_by: step.blocked_by || [],
        isolated: !!step.isolated
      }, 'manager');
      this.board.updateTask(task.id, { loop_key: this.loopKey, session: session || step.session || null, claim_state: 'UNCLAIMED' }, 'manager');
      created.push(this.board.task(task.id) || task);
    }
    this.logger(`[S-MAIN] 拆解 ${steps.length} 步 → 建单 ${created.map(t => t.id).join(',')}`);
    return created;
  }

  /** 收割合并：done 报告按建单顺序拼接；failed 单列。 */
  harvest() {
    const tasks = (this.board.tasks || []).filter(t => !this.loopKey || t.loop_key === this.loopKey);
    const done = tasks.filter(t => t.status === 'done');
    const failed = tasks.filter(t => t.status === 'failed');
    const parts = done.map(t => `[${t.id}] ${t.title}\n${t.result ?? ''}`.trim());
    const summary = parts.join('\n\n');
    return {
      ok: tasks.length > 0 && failed.length === 0 && done.length === tasks.length,
      total: tasks.length, done: done.length, failed: failed.length,
      summary,
      tasks: tasks.map(t => ({ id: t.id, status: t.status, claim_state: normalizeClaimState(t), display: displayStatus(t) }))
    };
  }

  async chat(text) {
    if (this.chatSink) return await this.chatSink(text);
    this.logger(`[S-MAIN] 回聊：${String(text).slice(0, 200)}`);
    return { text };
  }

  /** 等调度器空闲（无 scheduler 时立即返回） */
  async waitForIdle({ timeoutMs = 0 } = {}) {
    const s = this.scheduler;
    if (!s) return true;
    const started = Date.now();
    while (s.active.size > 0) {
      if (timeoutMs > 0 && Date.now() - started > timeoutMs) return false;
      await new Promise(r => setTimeout(r, 100));
    }
    return true;
  }

  /** 一条完整链：拆解→建单→（调度器已在跑）→收割→回聊 */
  async run(goal, { assignee = 'auto', timeoutMs = 0 } = {}) {
    const tasks = await this.dispatch(goal, { assignee });
    if (this.scheduler) this.scheduler.kick();
    await this.waitForIdle({ timeoutMs });
    const result = this.harvest();
    await this.chat(result.ok
      ? `完成 ${result.done}/${result.total}：\n${result.summary}`
      : `完成 ${result.done}/${result.total}，失败 ${result.failed}`);
    return result;
  }
}
