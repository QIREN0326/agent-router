// OWNER: FACTORY
// M4 S2/S3 · Alma 原生派发执行器（默认路径；旧 core/scheduler.mjs 保留为 legacy 双轨）。
//
// 分工：
//   · 判定：一律走 core/readiness.mjs 的 judgeTask（与 scheduling skill 同一纯函数，禁临场发挥）；
//   · 执行框：与旧 Scheduler 等价的事件/句柄/取消/排水语义（started / queued / blocked / error / idle）；
//   · 本文件不落盘、不 spawn 进程——真正跑会话的 run() 仍由 router.mjs 注入。
//
// 双轨可切：ROUTER_SCHED=legacy → core/scheduler.mjs（旧判定+旧执行框，逐字未改）；
//           ROUTER_SCHED=alma（默认） → 本文件。见 core/dispatch.mjs。
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { judgeTask } from './readiness.mjs';

/**
 * 续派判定（与旧 Scheduler kick() 同判）：终态任务 + 未起跑的 followup。
 * @returns {object|null} followup 对象或 null
 */
export function followupOf(task) {
  return task?.followup && !task.followup.state && ['done', 'failed'].includes(task.status) ? task.followup : null;
}

/**
 * 原生派发执行器。对外形状与 core/scheduler.mjs 的 Scheduler 一致（active/idle/kick/cancel/drain + 事件），
 * 差别只在判定来源：本类用 judgeTask，旧类用自己的 deps()。
 */
export class AlmaScheduler extends EventEmitter {
  /**
   * @param {{ board: object, agents: string[], concurrency?: Record<string, number>, run: Function,
   *           onDispatch?: Function, onHarvest?: Function }} opts
   */
  constructor({ board, agents, concurrency = {}, run, onDispatch = null, onHarvest = null } = {}) {
    super();
    if (!board) throw new Error('AlmaScheduler 需要 board');
    if (typeof run !== 'function') throw new Error('AlmaScheduler 需要 run 执行器');
    this.board = board;
    this.agents = agents || [];
    this.limits = concurrency || {};
    this.run = run;
    this.onDispatch = onDispatch;
    this.onHarvest = onHarvest;
    this.active = new Map();      // taskId -> { agent, handle, promise }
    this.queued = new Set();      // 已判定 ready 但因并发上限在排队的 taskId（含续派）
    this.blockedNotified = new Set();
    this.stopped = false;
    const kick = () => this.kick();
    board.on('task:created', kick);
    board.on('task:updated', kick);
  }

  limitOf(agent) { return Math.max(1, this.limits[agent] ?? 1); }
  runningCount(agent) { return [...this.active.values()].filter(a => a.agent === agent).length; }
  idle() { return this.active.size === 0 && this.queued.size === 0; }

  /** 判定世界（纯事实，不落盘）：供 judgeTask 用。 */
  world() {
    const activeByAgent = {};
    for (const { agent } of this.active.values()) activeByAgent[agent] = (activeByAgent[agent] || 0) + 1;
    return {
      tasks: this.board.tasks,
      roster: this.agents,
      limits: this.limits,
      activeTaskIds: new Set(this.active.keys()),
      activeByAgent
    };
  }

  /** 找阻塞失败依赖（仅用于 blocked 事件回包，不参与判定）。 */
  failedDep(task) {
    for (const id of task.blocked_by || []) {
      const b = this.board.task(id);
      if (!b || b.status === 'failed') return b || { id };
    }
    return null;
  }

  /**
   * 单遍增量派发（幂等）：按 board.tasks 顺序判定，启动即占并发位
   * ——与 readiness.simulateKick 同构，故可对拍。
   *
   * 性能注记：任务索引（byId）整轮只建一次（判定层 judgeTask 支持传入预建索引），
   * 避免每任务重建 Map 造成的 O(n²)。若派发过程中板任务数发生变化（理论上不会：
   * 本轮只改任务状态不增删任务），索引会按新长度重建以保持语义等价。
   */
  kick() {
    if (this.stopped || this.kicking) return;
    this.kicking = true;
    try {
      const tasks = [...this.board.tasks];
      let byId = new Map(tasks.map(t => [t.id, t]));
      for (const task of tasks) {
        if (this.active.has(task.id)) continue;
        if (this.board.tasks.length !== byId.size) {
          byId = new Map(this.board.tasks.map(t => [t.id, t]));   // 板任务集变化 → 索引重建
        }
        const followup = followupOf(task);
        const verdict = judgeTask(task, this.world(), byId);
        if (verdict.decision === 'ready' || verdict.decision === 'followup-ready') {
          this.queued.delete(task.id);
          this.start(task, followup);
        } else if (verdict.decision === 'queued') {
          if (!this.queued.has(task.id)) {
            this.queued.add(task.id);
            this.emit('queued', task, !!followup);
          }
        } else if (verdict.decision === 'dep-failed') {
          // 受阻通知一次性（旧 Scheduler blockedNotified 语义）
          if (!this.blockedNotified.has(task.id)) {
            this.blockedNotified.add(task.id);
            this.emit('blocked', task, this.failedDep(task) || { id: '?' });
          }
        }
        // skip：已在跑 / 不在花名册 / 状态不允许 —— 静默
      }
    } finally { this.kicking = false; }
  }

  start(task, followup) {
    const handle = {
      cancelled: false,
      child: null,
      attach(child) { this.child = child; if (this.cancelled) killTree(child); }
    };
    const round = followup ? (task.continuations || 0) + 1 : 0;
    this.board.updateTask(task.id, {
      status: 'in_progress',
      // 续派必须清掉上一轮的 result（旧报告已快照在 followup.previousResult）
      ...(followup ? { continuations: round, followup: { ...followup, state: 'running' }, result: null } : {}),
      reported: null
    });
    const entry = { agent: task.assignee, handle };
    this.active.set(task.id, entry);
    this.emit('started', task, !!followup);
    try { this.onDispatch?.({ task, followup, round, handle }); } catch { /* 派发钩子 fail-open */ }
    entry.promise = Promise.resolve()
      .then(() => this.run(this.board.task(task.id), task.assignee, { followup, round, handle }))
      .catch(e => this.emit('error', e, task))
      .finally(() => {
        this.active.delete(task.id);
        try { this.onHarvest?.({ task: this.board.task(task.id) }); } catch { /* 收割钩子 fail-open */ }
        this.kick();
        if (this.idle()) this.emit('idle');
      });
  }

  /** 取消排队中或执行中的任务（与旧 Scheduler 同语义） */
  cancel(id, reason = 'cancelled') {
    const task = this.board.task(id);
    if (!task) return { error: `task ${id} not found` };
    const entry = this.active.get(id);
    if (entry) {
      entry.handle.cancelled = true;
      entry.handle.reason = reason;
      if (entry.handle.child) killTree(entry.handle.child);
      return { ok: true, id, note: 'the running session is being terminated' };
    }
    if (task.status === 'pending' || task.followup) {
      this.queued.delete(id);
      this.board.updateTask(id, { status: 'failed', result: `Cancelled: ${reason}`, followup: null });
      return { ok: true, id };
    }
    return { error: `task ${id} is already ${task.status}` };
  }

  /** 等所有执行中的任务结束（收尾用） */
  async drain() {
    this.stopped = true;
    while (this.active.size) await Promise.allSettled([...this.active.values()].map(a => a.promise));
  }
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else try { child.kill('SIGKILL'); } catch { /* 进程已退出 */ }
}
