// Phase3 · 调度增强（能力就绪，默认不切换）：
//   1) 幂等派发键（task_id + 轮次）→ router_tickets ON CONFLICT DO NOTHING
//   2) 四类事件落库：完成 / 失败 / 超时 / 人工介入（append-only，fail-open）
//   3) 报告截断 4000 + 全文回传（沿用 router.mjs L243 语义）
//   4) worktree 派发前校验（存在 + git status --short 为空）
// 本文件只新增；router.mjs / core/scheduler.mjs / core/board.mjs 均未改动。
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { shouldHalt, checkDepth, isAllowed } from './guard.mjs';
import { openSpan, closeSpan } from './span.mjs';
import { emitToBus } from './event-sink.mjs';
import { route } from './magpie-route.mjs';

const execFileAsync = promisify(execFile);

export const REPORT_LIMIT = 4000;
export const EVENT_TYPES = Object.freeze({
  DONE: 'task:done',
  FAILED: 'task:failed',
  TIMEOUT: 'task:timeout',
  HUMAN: 'human:intervention'
});

/** 幂等派发键：同一任务的同一轮次永远得到同一个键 */
export function dispatchKey(taskId, round = 0) {
  return `dispatch:${taskId}:r${Number(round) || 0}`;
}

/**
 * 幂等建票：重复派发返回既有 ticket（deduped=true）。
 * 派发入口先过 Phase4 三守卫（默认开启，ROUTER_GUARD=off 旁路）：
 *   白名单 → 熔断 → 深度；拒绝则不派发，落一条 guard:blocked 事件（fail-open），返回可读错误。
 */
export async function ensureDispatchTicket(boardPg, { task, round = 0, by = 'router', chain = null, counts = null, allowlist = null, extra = [], parent = null, depth = 0, input = null, inputRef = null }) {
  // MAG-1：语义路由只定「首选席 + fallback 顺序」；guard 仍在此后照常执行。
  let routed = null;
  try {
    routed = route(task.intent || task.title || '', { session: task.session || task.id });
  } catch { routed = null; }
  const autoAssign = !task.assignee || task.assignee === 'auto' || task.assignee === 'agent-auto';
  const agentId = autoAssign && routed ? routed.member_order[0] : task.assignee;
  const spanId = openSpan({
    ticket: task.id, agent: agentId, parent, depth,
    input: input ?? task.spec ?? null, inputRef
  });
  // 守卫顺序：白名单 → 熔断 → 深度（ROUTER_GUARD=off 时三者均放行）
  let verdict = null;
  if (!isAllowed(agentId, { allowlist, extra, ticket: task.id })) {
    verdict = { ok: false, guard: 'allowlist', error: `白名单守卫：agent "${agentId}" 不在允许名单（env ROUTER_AGENT_ALLOWLIST 或内置最小集）` };
  }
  if (!verdict) {
    const c = counts || { rounds: round, stalls: task.stalls || 0, resets: task.resets || 0 };
    const halt = shouldHalt({ ...c, ticket: task.id });
    if (halt) verdict = { ok: false, guard: 'halt', error: halt };
  }
  if (!verdict) {
    const link = chain || task.chain || ['router', agentId];
    const depth = checkDepth(link, { spawning: true, ticket: task.id });
    if (!depth.ok) verdict = { ok: false, guard: 'depth', error: depth.error };
  }
  if (verdict) {
    try {
      if (typeof boardPg.appendEvent === 'function') {
        await boardPg.appendEvent(task.id, 'guard:blocked', 'guard', {
          guard: verdict.guard, error: verdict.error, chain: chain || task.chain || null, round
        });
      }
    } catch { /* 事件写库失败不阻断拒绝返回（fail-open） */ }
    closeSpan({ span_id: spanId, ok: false, summary: verdict.error, verdict: `guard:${verdict.guard}`, output: verdict.error });
    return { ok: false, guard: verdict.guard, error: verdict.error, task_id: task.id };
  }
  try {
    const ticket = await boardPg.createTask({
      title: task.title,
      spec: task.spec || '',
      assignee: agentId,
      blocked_by: task.blocked_by || [],
      isolated: !!task.isolated,
      idempotency_key: dispatchKey(task.id, round)
    }, by);
    closeSpan({
      span_id: spanId, ok: true,
      summary: `dispatched ${ticket.id}${ticket.deduped ? ' (deduped)' : ''} r${round}`,
      verdict: 'dispatched', output: ticket.id, outputRef: `ticket:${ticket.id}`
    });
    return { ...ticket, routing: routed ? { group: routed.group, order: routed.member_order } : null };
  } catch (e) {
    closeSpan({ span_id: spanId, ok: false, summary: e?.message || String(e), verdict: 'dispatch:error', output: e?.message || String(e) });
    throw e;
  }
}

const TIMEOUT_RE = /超时|timeout|timed out|ETIMEDOUT|SIGKILL|killed after/i;

/** 事件归类：只返回四类之一；其它事件返回 null（不入库） */
export function classifyEvent(name, ...args) {
  if (name === 'task:updated') {
    const task = args[0] || {};
    if (task.status === 'done') return EVENT_TYPES.DONE;
    if (task.status === 'failed') return EVENT_TYPES.FAILED;
    return null;
  }
  if (name === 'error') {
    const err = args[0];
    return TIMEOUT_RE.test(String(err?.message || err || '')) ? EVENT_TYPES.TIMEOUT : EVENT_TYPES.FAILED;
  }
  if (name === 'timeout') return EVENT_TYPES.TIMEOUT;
  if (name === 'message') {
    const msg = args[0] || {};
    return msg.severity === 'major' ? EVENT_TYPES.HUMAN : null;
  }
  if (name === 'human' || name === 'intervention') return EVENT_TYPES.HUMAN;
  return null;
}

/**
 * 挂载事件持久化（opt-in；默认执行路径不调用）。
 * fail-open：写库失败只记日志，绝不影响派发/事件分发。
 * @returns {() => void} detach
 */
export function attachEventPersistence({ board, scheduler, boardPg, logger = console.error, emitBus = emitToBus } = {}) {
  if (!board || !boardPg || typeof boardPg.appendEvent !== 'function') {
    throw new Error('attachEventPersistence 需要 board 与 boardPg.appendEvent');
  }
  const persist = async (type, task, payload, actor = 'router') => {
    try {
      const res = await boardPg.appendEvent(task?.id ?? null, type, actor, payload);
      if (!res?.acked) {
        logger(`[scheduler-pg] 事件写库未 ack（fail-open）: ${type} ${res?.error || ''}`);
        return;
      }
      // R-02：落库成功后单向推送总线；fire-and-forget，绝不 await、绝不阻断派发
      try {
        const p = emitBus({ ticket: task?.id ?? null, event_type: type, payload });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* 钩子本身异常同样 fail-open */ }
    } catch (e) {
      logger(`[scheduler-pg] 事件写库异常（fail-open）: ${type} ${e?.message || e}`);
    }
  };

  const onTaskUpdated = task => {
    const type = classifyEvent('task:updated', task);
    if (type) persist(type, task, { status: task.status, title: task.title });
  };
  const onMessage = msg => {
    const type = classifyEvent('message', msg);
    if (type) persist(type, { id: msg.task_id }, { from: msg.from, to: msg.to, severity: msg.severity, content: msg.content });
  };
  const onError = (err, task) => {
    const type = classifyEvent('error', err);
    persist(type, task, { error: String(err?.message || err) });
  };
  const onTimeout = (task, info) => persist(EVENT_TYPES.TIMEOUT, task, { info: info || null });

  board.on('task:updated', onTaskUpdated);
  board.on('message', onMessage);
  scheduler?.on?.('error', onError);
  scheduler?.on?.('timeout', onTimeout);

  return () => {
    board.off('task:updated', onTaskUpdated);
    board.off('message', onMessage);
    scheduler?.off?.('error', onError);
    scheduler?.off?.('timeout', onTimeout);
  };
}

/**
 * 报告注入截断：>limit 截断 + 指针；完整文本仍由调用方留板（get_task）。
 * 返回 { text, truncated, fullLength, fullPath }。
 */
export function truncateReport(text, { limit = REPORT_LIMIT, taskId = null, fullPath = null } = {}) {
  const full = String(text ?? '');
  if (full.length <= limit) return { text: full, truncated: false, fullLength: full.length, fullPath };
  const pointer = `\n…（报告已截断，完整内容用 get_task("${taskId ?? '?'}") 查看）`;
  return {
    text: full.slice(0, limit) + pointer,
    truncated: true,
    fullLength: full.length,
    fullPath
  };
}

/**
 * 派发前 worktree 校验：路径存在且是目录；git status --short 必须为空。
 * exec 可注入（测试用），默认 execFile。
 */
export async function validateWorktree(worktreePath, { exec = execFileAsync, git = 'git', cwd = null } = {}) {
  if (!worktreePath || !String(worktreePath).trim()) throw new Error('worktree 路径缺失，拒绝派发');
  let st;
  try { st = fs.statSync(worktreePath); }
  catch { throw new Error(`worktree 不存在，拒绝派发：${worktreePath}`); }
  if (!st.isDirectory()) throw new Error(`worktree 不是目录，拒绝派发：${worktreePath}`);
  let stdout;
  try {
    ({ stdout } = await exec(git, ['status', '--short'], { cwd: cwd || worktreePath, windowsHide: true }));
  } catch (e) {
    throw new Error(`worktree git status 失败，拒绝派发（${worktreePath}）：${e?.message || e}`);
  }
  const dirty = String(stdout || '').trim();
  if (dirty) throw new Error(`worktree 不干净，拒绝派发：${worktreePath}\n${dirty.slice(0, 500)}`);
  return { ok: true, path: worktreePath };
}
