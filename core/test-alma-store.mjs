// Alma 原生状态源 + 双写对拍底座单测（M2①③）。
// 验收口径（spec M2）：对拍 diff=0（读写往返一致）；ID 同步（真源定 ID）；影子失败 fail-open；
// 事件账可重建快照；读路径开关 legacy|alma 二选一且 legacy 永远可用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AlmaStore, createDualBoard, stateSourceMode, stateDir, STATE_SCHEMA } from './alma-store.mjs';
import { Board } from './board.mjs';
import { compare } from '../scripts/state-compare.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'alma-store-'));

test('AlmaStore：create/update/message/inbox/finish 写→读回一致，快照可对拍', () => {
  const dir = tmpDir();
  const store = new AlmaStore(path.join(dir, 'state'));
  const t = store.createTask({ title: 'T-dance', spec: 's', assignee: 'dev' }, 'manager');
  assert.equal(t.id, 'T1');
  store.updateTask('T1', { status: 'in_progress' }, 'dev');
  store.updateTask('T1', { status: 'done', result: 'ok' }, 'dev');
  const m = store.sendMessage({ from: 'manager', to: 'dev', content: 'hello' });
  assert.equal(m.id, 'M1');
  const inbox = store.inbox('dev', { unreadOnly: true });
  assert.equal(inbox.length, 1);
  assert.equal(store.inbox('dev', { unreadOnly: true }).length, 0, '已读不再投递');
  store.finish('done', 'manager');

  const again = new AlmaStore(path.join(dir, 'state')); // 重新载入快照
  assert.equal(again.task('T1').status, 'done');
  assert.equal(again.task('T1').result, 'ok');
  assert.equal(again.messages.length, 1);
  assert.equal(again.finished.summary, 'done');
  const snap = again.snapshot();
  assert.equal(snap.schema, STATE_SCHEMA);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('AlmaStore：删快照后可由 events.jsonl 重建（事件账=重建依据）', () => {
  const dir = tmpDir();
  const statePath = path.join(dir, 'state');
  const store = new AlmaStore(statePath);
  store.createTask({ title: 'a', assignee: 'dev' }, 'manager');
  store.sendMessage({ from: 'manager', to: 'dev', content: 'm' });
  store.finish('fin', 'manager');
  fs.rmSync(path.join(statePath, 'state.json'));
  const rebuilt = new AlmaStore(statePath);
  assert.equal(rebuilt.tasks.length, 1);
  assert.equal(rebuilt.messages.length, 1);
  assert.equal(rebuilt.finished.summary, 'fin');
  assert.equal(rebuilt.seq.task, 1, 'seq 由事件账恢复');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DualBoard：双写 ID 同步 + 读路径开关 legacy|alma 对拍 diff=0', () => {
  const dir = tmpDir();
  const legacy = new Board(path.join(dir, 'board.json'));
  const next = new AlmaStore(path.join(dir, 'alma-state'));
  const dual = createDualBoard({ legacy, next, mode: 'legacy' });

  const t = dual.createTask({ title: 'x', assignee: 'dev' }, 'manager');
  dual.updateTask(t.id, { status: 'in_progress' }, 'dev');
  dual.updateTask(t.id, { status: 'done', result: 'r' }, 'dev');
  dual.sendMessage({ from: 'manager', to: 'dev', content: 'msg' });
  dual.finish('sum', 'manager');

  assert.equal(next.task(t.id).id, t.id, '真源定 ID，新源跟随');
  assert.equal(next.task(t.id).status, 'done');
  // 对拍：board.json 快照 vs alma state 快照 → diff=0
  const legacySnap = JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
  const result = compare(legacySnap, next.snapshot(), []);
  assert.equal(result.ok, true, JSON.stringify(result.problems));

  // 读路径开关
  assert.equal(dual.task(t.id).status, 'done');
  const dualAlma = createDualBoard({ legacy, next, mode: 'alma' });
  assert.equal(dualAlma.task(t.id).status, 'done', 'alma 模式读新源');
  assert.equal(stateSourceMode({}), 'legacy');
  assert.equal(stateSourceMode({ ROUTER_STATE: 'alma' }), 'alma');
  assert.throws(() => stateSourceMode({ ROUTER_STATE: 'bogus' }), /只能是 legacy 或 alma/);
  assert.equal(stateDir({ ROUTER_STATE_DIR: dir }, '/ignored'), path.resolve(dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DualBoard：新源写失败 fail-open（计数、真源不受损、事件照常）', () => {
  const dir = tmpDir();
  const legacy = new Board(path.join(dir, 'board.json'));
  const next = new AlmaStore(path.join(dir, 'alma-state'));
  const broken = { ...next, createTask() { throw new Error('disk full'); } };
  const dual = createDualBoard({ legacy, next: broken, mode: 'legacy' });
  const events = [];
  legacy.on('task:created', task => events.push(task.id));
  const t = dual.createTask({ title: 'x', assignee: 'dev' }, 'manager');
  assert.equal(t.id, 'T1');
  assert.equal(legacy.tasks.length, 1, '真源完好');
  assert.equal(dual.stats.shadowFailures, 1, '影子失败计数');
  assert.deepEqual(events, ['T1'], '真源事件照常广播');
  fs.rmSync(dir, { recursive: true, force: true });
});
