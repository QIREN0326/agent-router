// 就绪判定 + 决策对拍（M3①⑤）。
// 验收口径（spec M3）：决策对拍一致率 100%（白名单双签）；受阻通知/followup/cancel 各 1 实测；
// recoverInterrupted 并入 skill 的工具面可用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Board } from './board.mjs';
import { Scheduler } from './scheduler.mjs';
import { judgeTask, evaluateReadiness, readySet, simulateKick, blockedNotices, recoverableTasks } from './readiness.mjs';

const never = () => new Promise(() => {}); // run 不落地：冻结 active 集，trace 稳定

/** 起真实旧 Scheduler，采集事件 trace（started/queued/blocked）。 */
function traceOldScheduler(board, { agents, concurrency = {} } = {}) {
  const trace = { started: [], queued: [], blocked: [] };
  const scheduler = new Scheduler({ board, agents, concurrency, run: never });
  scheduler.on('started', t => trace.started.push(t.id));
  scheduler.on('queued', t => trace.queued.push(t.id));
  scheduler.on('blocked', t => trace.blocked.push(t.id));
  scheduler.kick();
  return { trace, scheduler };
}

test('决策对拍：旧 Scheduler kick() trace ≡ 新 simulateKick()（100% 一致，白名单空）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-compare-'));
  const board = new Board(path.join(dir, 'board.json'));
  board.createTask({ title: 'a', assignee: 'dev' }, 'manager');                    // T1 ready
  board.createTask({ title: 'b', assignee: 'dev', blocked_by: ['T1'] }, 'manager'); // T2 blocked（T1 未 done）
  board.createTask({ title: 'c', assignee: 'qa' }, 'manager');                     // T3 ready
  board.createTask({ title: 'd', assignee: 'ghost' }, 'manager');                  // T4 skip（不在花名册）
  board.updateTask('T3', { status: 'failed' }, 'manager');
  board.createTask({ title: 'e', assignee: 'qa', blocked_by: ['T3'] }, 'manager');  // T5 dep-failed → 受阻通知

  const snapshot = structuredClone(board.tasks); // 对拍基准 = kick 前快照（旧 Scheduler kick 会改写状态）
  const { trace } = traceOldScheduler(board, { agents: ['dev', 'qa'], concurrency: { dev: 5, qa: 5 } });
  const world = { tasks: snapshot, activeTaskIds: [], roster: ['dev', 'qa'], activeByAgent: {}, limits: { dev: 5, qa: 5 } };
  const mine = simulateKick(world);

  assert.deepEqual(mine.started, trace.started, 'started 序一致');
  assert.deepEqual(mine.queued, trace.queued, 'queued 序一致');
  assert.deepEqual(mine.blocked, trace.blocked, 'blocked 序一致');
  assert.deepEqual(trace.started, ['T1'], 'T1 启动；T2 依赖未完；T4 不在花名册');
  assert.deepEqual(trace.blocked, ['T5'], '受阻通知（T3 失败）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('决策对拍：并发上限下 kick 单遍增量语义一致（limit=1 → 1 启动 1 排队）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-cap-'));
  const board = new Board(path.join(dir, 'board.json'));
  board.createTask({ title: 'a', assignee: 'dev' }, 'manager');
  board.createTask({ title: 'b', assignee: 'dev' }, 'manager');
  const snapshot = structuredClone(board.tasks);
  const { trace } = traceOldScheduler(board, { agents: ['dev'], concurrency: { dev: 1 } });
  const mine = simulateKick({ tasks: snapshot, activeTaskIds: [], roster: ['dev'], activeByAgent: {}, limits: { dev: 1 } });
  assert.deepEqual(mine.started, trace.started);
  assert.deepEqual(mine.queued, trace.queued);
  assert.deepEqual(trace.started, ['T1']);
  assert.deepEqual(trace.queued, ['T2']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('实测①：受阻通知只发一次（dep-failed 不重复）；blockedNotices 幂等', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blocked-'));
  const board = new Board(path.join(dir, 'board.json'));
  board.createTask({ title: 'dep', assignee: 'dev' }, 'manager');
  board.updateTask('T1', { status: 'failed' }, 'manager');
  board.createTask({ title: 'child', assignee: 'dev', blocked_by: ['T1'] }, 'manager');
  const world = { tasks: board.tasks, activeTaskIds: [], roster: ['dev'] };
  const notified = new Set();
  const first = blockedNotices(world, notified);
  const second = blockedNotices(world, notified);
  assert.equal(first.length, 1);
  assert.equal(second.length, 0, '第二次零通知（blockedNotified 语义）');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('实测②：followup 续派判定（终态 + 未起跑 followup → followup-ready）', () => {
  const task = { id: 'T9', status: 'done', assignee: 'dev', followup: { message: 'more', state: null }, blocked_by: [] };
  const v = judgeTask(task, { tasks: [task], activeTaskIds: [], roster: ['dev'] });
  assert.equal(v.decision, 'followup-ready');
  const running = { ...task, followup: { message: 'more', state: 'running' } };
  assert.equal(judgeTask(running, { tasks: [running], activeTaskIds: [], roster: ['dev'] }).decision, 'skip');
});

test('实测③：cancel 取消语义（pending → failed + Cancelled 备注；active → 终止路径）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-cancel-'));
  const board = new Board(path.join(dir, 'board.json'));
  board.createTask({ title: 'dep', assignee: 'dev' }, 'manager');   // T1：占住不结束（run=never）
  board.createTask({ title: 'x', assignee: 'dev' }, 'manager');     // T2：并发 1 → 排队中（pending）
  const { scheduler } = traceOldScheduler(board, { agents: ['dev'], concurrency: { dev: 1 } });
  assert.equal(board.task('T2').status, 'pending', 'T2 在排队');

  const res = scheduler.cancel('T2', 'no longer needed');
  assert.equal(res.ok, true);
  assert.equal(board.task('T2').status, 'failed');
  assert.match(board.task('T2').result, /Cancelled: no longer needed/);

  const activeRes = scheduler.cancel('T1', 'stop the run');
  assert.equal(activeRes.ok, true);
  assert.match(activeRes.note, /terminated/, 'active 任务走会话终止路径');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recoverInterrupted 工具面：in_progress 且无活跃执行 = 重放候选', () => {
  const world = {
    tasks: [
      { id: 'T1', status: 'in_progress', assignee: 'dev' },
      { id: 'T2', status: 'in_progress', assignee: 'qa' },
      { id: 'T3', status: 'done', assignee: 'dev' }
    ],
    activeTaskIds: ['T2']
  };
  const rec = recoverableTasks(world);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].task_id, 'T1');
  assert.equal(rec[0].action, 'requeue-or-fail');
});
