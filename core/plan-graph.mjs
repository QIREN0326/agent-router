// C2 · 计划图不变量校验（M1，小件）。
// Derived from crewvela@51525c6 src-tauri/src/multi_agent/plan_validation.rs:23-120 (MIT); rewritten for Alma.
//
// 机制：跨 runtime 并行实现必须「独立 worktree + 跨 runtime 只读复审 + 最终 Integrator 汇总全部复审」。
// 本文件是**纯函数**：只吃图（agents + tasks），不碰状态、不写盘、不派发。
// 挂在就绪判定与每阶验收门前置：不通过 = 拒绝放行（拒绝理由带稳定 code，供 skill/账本引用）。
//
// 与原实现的差异（有意）：原实现返回单行中文串；这里返回结构化 violations[]（每条带 code），
// 便于告警分级、白名单与对拍；判定逻辑逐条对齐，不放宽也不加严。

/** 违规码：缺独立 worktree / 缺跨 runtime 复审 / 缺 Integrator 汇总 / Integrator 未用 worktree。 */
export const C2_CODES = Object.freeze({
  NO_WORKTREE: 'C2_NO_WORKTREE',
  NO_CROSS_REVIEW: 'C2_NO_CROSS_REVIEW',
  NO_INTEGRATOR: 'C2_NO_INTEGRATOR',
  INTEGRATOR_NOT_WORKTREE: 'C2_INTEGRATOR_NOT_WORKTREE'
});

const ROLE_WORKER = 'worker';
const ROLE_REVIEWER = 'reviewer';
const ROLE_INTEGRATOR = 'integrator';
const WORKSPACE_READONLY = 'readonly';
const WORKSPACE_WORKTREE = 'worktree';

const titleOf = task => String(task?.title ?? task?.key ?? '');

/**
 * 校验并行复审图。
 * @param {{agents: {key: string, runtime: string, role: string}[], tasks: {key: string, title?: string, assignee: string, depends_on?: string[], workspace: string}[]}} graph
 * @returns {{ok: boolean, violations: {code: string, task?: string, message: string}[], stats: object}}
 */
export function validateParallelReviewGraph(graph = {}) {
  const agents = Array.isArray(graph.agents) ? graph.agents : [];
  const tasks = Array.isArray(graph.tasks) ? graph.tasks : [];
  const agentsByKey = new Map(agents.map(a => [a.key, a]));
  const agentOf = task => agentsByKey.get(task.assignee) || null;
  const roleOf = task => agentOf(task)?.role ?? null;
  const runtimeOf = task => agentOf(task)?.runtime ?? null;
  const deps = task => (Array.isArray(task.depends_on) ? task.depends_on : []);

  const reviewTasks = tasks.filter(t => roleOf(t) === ROLE_REVIEWER);
  const reviewKeys = new Set(reviewTasks.map(t => t.key));
  const integrationTasks = tasks.filter(t => roleOf(t) === ROLE_INTEGRATOR);
  const implementationTasks = tasks.filter(t =>
    t.workspace !== WORKSPACE_READONLY
    && !deps(t).some(dep => reviewKeys.has(dep))
    && roleOf(t) === ROLE_WORKER
  );
  const implementationRuntimes = new Set(implementationTasks.map(runtimeOf).filter(Boolean));

  const violations = [];
  const add = (code, task, message) => violations.push({ code, ...(task ? { task: task.key } : {}), message });

  const parallel = implementationTasks.length >= 2 && implementationRuntimes.size >= 2;
  if (parallel) {
    for (const impl of implementationTasks) {
      if (impl.workspace !== WORKSPACE_WORKTREE) {
        add(C2_CODES.NO_WORKTREE, impl,
          `并行实现任务「${titleOf(impl)}」必须使用独立 worktree，才能生成可审计、可安全集成的提交`);
      }
      const implRuntime = runtimeOf(impl);
      const crossReviewed = reviewTasks.some(review =>
        review.workspace === WORKSPACE_READONLY
        && deps(review).includes(impl.key)
        && runtimeOf(review) !== implRuntime
      );
      if (!crossReviewed) {
        add(C2_CODES.NO_CROSS_REVIEW, impl,
          `并行实现任务「${titleOf(impl)}」缺少由不同 runtime 执行的独立只读复审任务`);
      }
    }
    const missingIntegration = reviewTasks.filter(review =>
      !integrationTasks.some(integration => deps(integration).includes(review.key))
    );
    if (!integrationTasks.length || missingIntegration.length) {
      add(C2_CODES.NO_INTEGRATOR, null,
        `多 runtime 并行实现必须由最终集成任务依赖全部跨审任务${missingIntegration.length ? `（未覆盖：${missingIntegration.map(t => t.key).join(', ')}）` : ''}`);
    }
    for (const integration of integrationTasks) {
      if (integration.workspace !== WORKSPACE_WORKTREE) {
        add(C2_CODES.INTEGRATOR_NOT_WORKTREE, integration,
          `最终集成任务「${titleOf(integration)}」必须使用独立 worktree`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      agents: agents.length,
      tasks: tasks.length,
      implementation_tasks: implementationTasks.length,
      implementation_runtimes: implementationRuntimes.size,
      review_tasks: reviewTasks.length,
      integration_tasks: integrationTasks.length,
      parallel_invariant_applied: parallel
    }
  };
}

/**
 * 就绪/验收门前置：不通过即拒绝放行（返回 null 或拒绝说明）。
 * mode='warn' 只降级为告警（降级状态必须落 ledger），默认 'enforce'。
 */
export function planGraphGate(graph, { mode = 'enforce' } = {}) {
  const result = validateParallelReviewGraph(graph);
  if (result.ok) return { ok: true, mode, result };
  if (mode === 'warn') return { ok: true, mode, degraded: true, result };
  return {
    ok: false,
    mode,
    result,
    error: `plan graph rejected: ${result.violations.map(v => `${v.code}${v.task ? `@${v.task}` : ''}`).join(', ')}`
  };
}
