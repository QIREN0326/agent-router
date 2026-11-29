// M4 S2/S3 · 派发面双轨单测：原生执行器 vs 旧 Scheduler（对拍）+ 切换闸 + 崩溃重放对拍。
// 口径：同一份 board 事实，两条路的 started/queued/blocked 三序逐条一致（差异必须进白名单才允许）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Board } from './board.mjs';
import { Scheduler } from './scheduler.mjs';
import { AlmaScheduler, followupOf } from './sched-native.mjs';
import { createScheduler, schedMode, schedSwitchHint, SCHED_MODES } from './dispatch.mjs';
import { recoverInterrupted as recoverNative, recoveryPreview } from './recover.mjs';
import { recoverInterrupted as recoverLegacy } from './main-agent-loop.mjs';

const tmpBoard = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-native-'));
  return { board: new Board(path.join(dir, 'board.json')), dir };
};

/** 按 fixture 造板（与 scripts/sched-compare.mjs 的 DEFAULT_FIXTURES 同形）。 */
function seedBoard(fixture) {
  const { board, dir } = tmpBoard();
  for (const t of fixture.tasks) {
    board.createTask({ title: t.title, spec: t.spec || '', assignee: t.assignee, blocked_by: t.blocked_by || [] }, 'manager');
    const patch = {};
    if (t.status && t.status !== 'pending') patch.status = t.status;
    if (t.followup) patch.followup = t.followup;
    if (Object.keys(patch).length) board.updateTask(t.id, patch, 'manager');
  }
  return { board, dir };
}

/** 用同一 fixture 驱动两种执行器，收 trace。 */
function traceOf(Ctor, fixture) {
  const { board, dir } = seedBoard(fixture);
  const trace = { started: [], queued: [], blocked: [], modes: [] };
  const scheduler = new Ctor({ board, agents: fixture.roster, concurrency: fixture.limits || {}, run: () => new Promise(() => {}) });
  scheduler.on('started', (t, f) => trace.started.push(`${t.id}:${f ? 'followup' : 'fresh'}`));
  scheduler.on('queued', (t, f) => trace.queued.push(`${t.id}:${f ? 'followup' : 'fresh'}`));
  scheduler.on('blocked', (t, dep) => trace.blocked.push(`${t.id}<-${dep.id}`));
  scheduler.kick();
  scheduler.kick(); // 幂等：第二遍不得重复启动
  const snapshot = structuredClone(board.tasks);
  scheduler.stopped = true;
  fs.rmSync(dir, { recursive: true, force: true });
  return { trace, snapshot };
}

const FIXTURES = [
  {
    name: 'basic-matrix',
    tasks: [
      { id: 'T1', title: 'a', assignee: 'dev', status: 'pending', blocked_by: [] },
      { id: 'T2', title: 'b', assignee: 'dev', status: 'pending', blocked_by: ['T1'] },
      { id: 'T3', title: 'c', assignee: 'qa', status: 'failed', blocked_by: [] },
      { id: 'T4', title: 'd', assignee: 'ghost', status: 'pending', blocked_by: [] },
      { id: 'T5', title: 'e', assignee: 'qa', status: 'pending', blocked_by: ['T3'] }
    ],
    roster: ['dev', 'qa'], limits: { dev: 5, qa: 5 }
  },
  {
    name: 'concurrency-cap',
    tasks: [
      { id: 'T1', title: 'a', assignee: 'dev', status: 'pending', blocked_by: [] },
      { id: 'T2', title: 'b', assignee: 'dev', status: 'pending', blocked_by: [] }
    ],
    roster: ['dev'], limits: { dev: 1 }
  },
  {
    name: 'followup-bypasses-deps',
    tasks: [
      { id: 'T1', title: 'a', assignee: 'dev', status: 'done', blocked_by: [], followup: { message: 'more', state: null, previousResult: 'old' } }
    ],
    roster: ['dev'], limits: { dev: 5 }
  }
];

test('S2 对拍：AlmaScheduler 与旧 Scheduler 的 started/queued/blocked 三序逐条一致', () => {
  for (const fixture of FIXTURES) {
    const legacy = traceOf(Scheduler, fixture);
    const alma = traceOf(AlmaScheduler, fixture);
    assert.deepEqual(alma.trace, legacy.trace, `fixture=${fixture.name}`);
    assert.deepEqual(
      alma.snapshot.map(t => ({ id: t.id, status: t.status, result: t.result, followup: t.followup ?? null })),
      legacy.snapshot.map(t => ({ id: t.id, status: t.status, result: t.result, followup: t.followup ?? null })),
      `fixture=${fixture.name} 板态必须一致`
    );
  }
});

test('S2 幂等/并发：第二遍 kick 不重复启动；超限只排队不丢', () => {
  const { board, dir } = tmpBoard();
  board.createTask({ title: 'a', spec: 'x', assignee: 'dev' }, 'manager');
  board.createTask({ title: 'b', spec: 'x', assignee: 'dev' }, 'manager');
  const sched = new AlmaScheduler({ board, agents: ['dev'], concurrency: { dev: 1 }, run: () => new Promise(() => {}) });
  const started = [], queued = [];
  sched.on('started', t => started.push(t.id));
  sched.on('queued', t => queued.push(t.id));
  sched.kick();
  sched.kick();
  assert.deepEqual(started, ['T1']);
  assert.deepEqual(queued, ['T2']);
  assert.equal(sched.active.size, 1);
  assert.equal(sched.idle(), false);
  sched.stopped = true;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('S2 续派：followup-ready 起跑时清旧 result 并置 running（与旧语义同）', async () => {
  const { board, dir } = tmpBoard();
  const t = board.createTask({ title: 'a', spec: 'x', assignee: 'dev' }, 'manager');
  board.updateTask(t.id, { status: 'done', result: 'old report', followup: { message: 'more', previousResult: 'old report' } }, 'manager');
  assert.ok(followupOf(board.task(t.id)), '终态 + 未起跑 followup 必须是续派候选');
  let release;
  const sched = new AlmaScheduler({ board, agents: ['dev'], concurrency: { dev: 1 }, run: () => new Promise(r => { release = r; }) });
  const started = [];
  sched.on('started', (task, isFollowup) => started.push({ id: task.id, isFollowup }));
  sched.kick();
  await new Promise(r => setTimeout(r, 10)); // run() 在微任务里才被调用，等它拿到 release
  assert.deepEqual(started, [{ id: 'T1', isFollowup: true }]);
  const after = board.task('T1');
  assert.equal(after.status, 'in_progress');
  assert.equal(after.result, null, '续派必须清掉上一轮 result');
  assert.equal(after.continuations, 1);
  assert.equal(after.followup.state, 'running');
  assert.equal(after.followup.previousResult, 'old report');
  release();
  await new Promise(r => setTimeout(r, 20));
  sched.stopped = true;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('S2 取消：pending → failed + Cancelled；active → 终止路径；未知任务报错', async () => {
  const { board, dir } = tmpBoard();
  const a = board.createTask({ title: 'a', spec: 'x', assignee: 'dev' }, 'manager');
  const b = board.createTask({ title: 'b', spec: 'x', assignee: 'dev' }, 'manager');
  let release;
  const sched = new AlmaScheduler({ board, agents: ['dev'], concurrency: { dev: 1 }, run: () => new Promise(r => { release = r; }) });
  sched.kick(); // T1 起跑，T2 排队
  await new Promise(r => setTimeout(r, 10)); // 等 run() 真正拿到句柄
  assert.equal(sched.cancel(b.id, 'user asked').ok, true);
  assert.equal(board.task(b.id).status, 'failed');
  assert.match(String(board.task(b.id).result), /Cancelled: user asked/);
  const running = sched.cancel(a.id, 'stop');
  assert.equal(running.ok, true);
  assert.equal(running.note, 'the running session is being terminated');
  assert.equal(sched.active.get(a.id).handle.cancelled, true);
  assert.match(sched.cancel('T999', 'x').error, /not found/);
  release();
  await new Promise(r => setTimeout(r, 20));
  sched.stopped = true;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('S2 事件面：error 不吞（fail-open 给上层记日志）；drain 停在跑任务', async () => {
  const { board, dir } = tmpBoard();
  board.createTask({ title: 'boom', spec: 'x', assignee: 'dev' }, 'manager');
  const sched = new AlmaScheduler({ board, agents: ['dev'], concurrency: { dev: 1 }, run: async () => { throw new Error('runner exploded'); } });
  const errors = [];
  let idleEvents = 0;
  sched.on('error', e => errors.push(e.message));
  sched.on('idle', () => { idleEvents++; });
  sched.kick();
  await sched.drain();
  assert.deepEqual(errors, ['runner exploded']);
  assert.equal(sched.active.size, 0);
  assert.ok(idleEvents >= 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('S3 闸：ROUTER_SCHED 解析（默认 alma / legacy 一键回旧 / 非法回落 alma）+ 档位可点', async () => {
  assert.deepEqual([...SCHED_MODES], ['alma', 'legacy']);
  assert.equal(schedMode({}), 'alma');
  assert.equal(schedMode({ ROUTER_SCHED: 'legacy' }), 'legacy');
  assert.equal(schedMode({ ROUTER_SCHED: ' LEGACY ' }), 'legacy');
  assert.equal(schedMode({ ROUTER_SCHED: 'yolo' }), 'alma');
  assert.match(schedSwitchHint('legacy'), /ROUTER_SCHED=alma/);
  assert.match(schedSwitchHint('alma'), /ROUTER_SCHED=legacy/);

  const { board, dir } = tmpBoard();
  const opts = { board, agents: ['dev'], concurrency: { dev: 1 }, run: () => new Promise(() => {}) };
  const alma = await createScheduler(opts, { mode: 'alma' });
  assert.equal(alma.mode, 'alma');
  assert.ok(alma.scheduler instanceof AlmaScheduler);
  const legacy = await createScheduler(opts, { mode: 'legacy' });
  assert.equal(legacy.mode, 'legacy');
  assert.ok(legacy.scheduler instanceof Scheduler);
  assert.notEqual(legacy.scheduler.constructor, AlmaScheduler);
  alma.scheduler.stopped = true;
  legacy.scheduler.stopped = true;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('S3 崩溃重放：core/recover.mjs 与旧 main-agent-loop 的 recoverInterrupted 结果逐条一致', () => {
  const seed = () => {
    const { board, dir } = tmpBoard();
    const claimed = board.createTask({ title: 'claimed', spec: 'x', assignee: 'dev' }, 'manager');
    board.updateTask(claimed.id, { status: 'in_progress', claim_state: 'CLAIMED', result: 'partial work' }, 'router');
    const followup = board.createTask({ title: 'fu', spec: 'x', assignee: 'dev' }, 'manager');
    board.updateTask(followup.id, { status: 'done', followup: { message: 'again', state: 'running' } }, 'manager');
    const mgr = board.createTask({ title: 'manager own', spec: 'x', assignee: 'manager' }, 'manager');
    board.updateTask(mgr.id, { status: 'in_progress' }, 'manager');
    return { board, dir };
  };
  const a = seed();
  const b = seed();
  const mine = recoverNative(a.board, { by: 'S0-replay', at: '2026-11-29T00:00:00.000Z' });
  const theirs = recoverLegacy(b.board, { by: 'S0-replay', at: '2026-11-29T00:00:00.000Z' });
  assert.deepEqual(mine, theirs);
  // 两块板是两次独立建板，时间戳必然不同：只比对语义字段
  const strip = tasks => tasks.map(t => {
    const { created_at, updated_at, started_at, finished_at, ...rest } = t;
    return rest;
  });
  assert.deepEqual(strip(a.board.tasks), strip(b.board.tasks));
  assert.equal(mine.recovered.length, 1);
  assert.equal(mine.followups.length, 1);
  const preview = recoveryPreview(a.board);
  assert.deepEqual(preview.recover, []);
  assert.deepEqual(preview.followup_reset, []);
  fs.rmSync(a.dir, { recursive: true, force: true });
  fs.rmSync(b.dir, { recursive: true, force: true });
});
