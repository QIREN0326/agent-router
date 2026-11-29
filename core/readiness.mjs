// 就绪判定（M3①）：plan-weave block 依赖图的确定性判定 tool。
// Alma original（判定语义与 core/scheduler.mjs 的 deps()/kick() 逐条对齐，作为 G8 决策对拍的新侧）。
//
// 职责边界（M3）：
//   · 只做「事实 → 派发判定」纯函数（谁 ready / blocked / dep-failed / followup / skip），不 spawn 不落盘；
//   · 派发/续派/取消的执行动作迁 Alma 线程派发 + 调度 skill（alma/skills/scheduling/SKILL.md）；
//   · 并发上限 = skill 规则 + 本文件的计数入参（activeByAgent）；
//   · recoverInterrupted 语义并入 skill，工具面由 recoverableTasks() 提供。
//
// 对拍口径（G8/M3）：对同一 board 事实，evaluateReadiness 的 ready 集合与旧 Scheduler
// kick() 实际启动集合必须一致（差异走 docs/whitelists/sched-compare.json 白名单双签）。

/**
 * 单任务判定（纯函数）。
 * @param {object} task Board 任务
 * @param {{ tasks: object[], activeTaskIds: Set<string>|string[], roster: string[],
 *           activeByAgent?: Record<string, number>, limits?: Record<string, number> }} world
 * @param {Map<string,object>|null} [byId] 预建任务索引（可选）。全板判定时由调用方建一次传入，
 *        避免每个任务重建 Map 造成 O(n²)；不传则按 world.tasks 现建（语义完全相同）。
 * @returns {{ task_id: string, decision: 'ready'|'blocked'|'dep-failed'|'followup-ready'|'queued'|'skip', reason: string, failed_dep?: string }}
 */
export function judgeTask(task, world, byId = null) {
  const active = world.activeTaskIds instanceof Set ? world.activeTaskIds : new Set(world.activeTaskIds || []);
  const index = byId || new Map((world.tasks || []).map(t => [t.id, t]));
  const roster = world.roster || [];

  if (active.has(task.id)) return { task_id: task.id, decision: 'skip', reason: 'already-active' };
  if (!roster.includes(task.assignee)) return { task_id: task.id, decision: 'skip', reason: 'assignee-not-on-roster' };

  // 续派（与旧 Scheduler kick() 同判）：followup 未起跑且任务已终结 → followup-ready（不看依赖）
  const followup = task.followup && !task.followup.state && ['done', 'failed'].includes(task.status) ? task.followup : null;
  if (followup) return withConcurrency(task, world, { task_id: task.id, decision: 'followup-ready', reason: 'pending-followup' });
  if (task.status !== 'pending') return { task_id: task.id, decision: 'skip', reason: `status=${task.status}` };

  // 依赖判定（与旧 Scheduler deps() 同判）：缺件/失败 → dep-failed；未完成 → blocked；全 done 且不再活跃 → ready
  const blockers = (task.blocked_by || []).map(id => index.get(id) || null);
  const failed = blockers.find(b => !b || b.status === 'failed');
  if (failed) return { task_id: task.id, decision: 'dep-failed', reason: 'dependency failed or missing', failed_dep: failed?.id ?? (task.blocked_by || []).find(id => !index.get(id)) };
  const ready = blockers.every(b => b && b.status === 'done' && !active.has(b.id));
  if (!ready) return { task_id: task.id, decision: 'blocked', reason: 'dependency not finished' };
  return withConcurrency(task, world, { task_id: task.id, decision: 'ready', reason: 'deps satisfied' });
}

function withConcurrency(task, world, verdict) {
  if (verdict.decision !== 'ready' && verdict.decision !== 'followup-ready') return verdict;
  const running = (world.activeByAgent || {})[task.assignee] ?? 0;
  const limit = Math.max(1, (world.limits || {})[task.assignee] ?? 1);
  if (running >= limit) return { ...verdict, decision: 'queued', reason: `concurrency ${running} ≥ ${limit}` };
  return verdict;
}

/** 全板判定（board.tasks 顺序即旧 kick() 的遍历顺序 → ready 序天然对拍）。 */
export function evaluateReadiness(world) {
  const tasks = world.tasks || [];
  const byId = new Map(tasks.map(t => [t.id, t]));   // 索引建一次（O(n)），非每任务重建（O(n²)）
  return tasks.map(t => judgeTask(t, world, byId));
}

/** ready 集合（decision ∈ ready/followup-ready）——与旧 Scheduler 启动集合对拍用。 */
export function readySet(world) {
  return evaluateReadiness(world).filter(d => d.decision === 'ready' || d.decision === 'followup-ready').map(d => d.task_id);
}

/**
 * kick 单遍增量模拟（与旧 Scheduler.kick() 同构）：按 board.tasks 顺序判定，
 * 启动即占并发位（后续任务看到的 active/计数随之变化），产出 trace 供 G8 对拍。
 * @returns {{ started: string[], queued: string[], blocked: string[] }}
 */
export function simulateKick(world) {
  const active = new Set(world.activeTaskIds instanceof Set ? [...world.activeTaskIds] : (world.activeTaskIds || []));
  const activeByAgent = { ...(world.activeByAgent || {}) };
  const started = [], queued = [], blocked = [];
  const tasks = world.tasks || [];
  const byId = new Map(tasks.map(t => [t.id, t]));   // 索引建一次（O(n)），非每任务重建（O(n²)）
  for (const task of tasks) {
    const v = judgeTask(task, { ...world, activeTaskIds: active, activeByAgent }, byId);
    if (v.decision === 'ready' || v.decision === 'followup-ready') {
      started.push(task.id);
      active.add(task.id);
      activeByAgent[task.assignee] = (activeByAgent[task.assignee] || 0) + 1;
    } else if (v.decision === 'queued') {
      queued.push(task.id);
    } else if (v.decision === 'dep-failed') {
      blocked.push(task.id); // 一次性通知（旧 Scheduler blockedNotified）
    }
  }
  return { started, queued, blocked };
}

/** 受阻通知（一次性）：dep-failed 的任务每个只报一次（旧 Scheduler blockedNotified 语义）。 */
export function blockedNotices(world, alreadyNotified = new Set()) {
  const notices = [];
  for (const d of evaluateReadiness(world)) {
    if (d.decision === 'dep-failed' && !alreadyNotified.has(d.task_id)) {
      alreadyNotified.add(d.task_id);
      notices.push(d);
    }
  }
  return notices;
}

/**
 * recoverInterrupted（M3④，并入调度 skill 的工具面）：
 * 崩溃/中断重放候选 = 标记 in_progress 但已无活跃执行的任务（含其 followup 进行态）。
 * 语义与 core/claims.mjs isRecoverable 对齐（CLAIMED 且 in_progress）。
 */
export function recoverableTasks(world) {
  const active = world.activeTaskIds instanceof Set ? world.activeTaskIds : new Set(world.activeTaskIds || []);
  return (world.tasks || [])
    .filter(t => t.status === 'in_progress' && !active.has(t.id))
    .map(t => ({ task_id: t.id, assignee: t.assignee, claim: 'CLAIMED', action: 'requeue-or-fail' }));
}
