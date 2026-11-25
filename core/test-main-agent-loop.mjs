// R1 · S-MAIN + S0 并表单测：拆解 / 建单幂等 / 收割 / 崩溃重放 / claims 五态
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Board } from '../core/board.mjs';
import { MainAgentLoop, decomposeGoal, recoverInterrupted } from '../core/main-agent-loop.mjs';
import { claimStateOf, displayStatus, isRecoverable } from '../core/claims.mjs';

const tmpBoard = () => new Board(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r1loop-')), 'board.json'));

test('拆解：编号行/换行/分号；单句一单；上限截断', () => {
  assert.equal(decomposeGoal('').length, 0);
  assert.deepEqual(decomposeGoal('做一件事').map(s => s.title), ['做一件事']);
  assert.deepEqual(decomposeGoal('1. 甲\n2. 乙').map(s => s.title), ['甲', '乙']);
  assert.deepEqual(decomposeGoal('甲；乙；丙').map(s => s.title), ['甲', '乙', '丙']);
  assert.equal(decomposeGoal(Array.from({ length: 20 }, (_, i) => `t${i}`).join('\n')).length, 8);
});

test('claims 五态：status 皮 → claim 骨 → display 投影', () => {
  assert.equal(claimStateOf('pending'), 'UNCLAIMED');
  assert.equal(claimStateOf('in_progress'), 'CLAIMED');
  assert.equal(claimStateOf('done'), 'COMPLETED');
  assert.equal(claimStateOf('failed'), 'UNCLAIMED');
  assert.equal(displayStatus({ status: 'in_progress' }), 'running');
  assert.equal(displayStatus({ status: 'done' }), 'completed');
  assert.equal(isRecoverable({ status: 'in_progress', claim_state: 'CLAIMED' }), true);
  assert.equal(isRecoverable({ status: 'done', claim_state: 'COMPLETED' }), false);
});

test('S-MAIN：拆解→建单（幂等）→收割合并', async () => {
  const board = tmpBoard();
  const loop = new MainAgentLoop({ board });
  const tasks = await loop.dispatch('1. 甲\n2. 乙', { assignee: 'claude' });
  assert.equal(tasks.length, 2);
  const again = await loop.dispatch('1. 甲\n2. 乙', { assignee: 'claude' });
  assert.equal(again.length, 2);
  assert.equal(board.tasks.length, 2, '同一 loopKey 下同标题不得重复建单');
  board.updateTask('T1', { status: 'done', result: 'A 结果' });
  board.updateTask('T2', { status: 'done', result: 'B 结果' });
  const h = loop.harvest();
  assert.equal(h.ok, true);
  assert.equal(h.done, 2);
  assert.match(h.summary, /A 结果[\s\S]*B 结果/);
  assert.equal(h.tasks[0].display, 'completed');
});

test('崩溃重放：CLAIMED+in_progress → pending，部分结果留档，二次重放不重复', () => {
  const board = tmpBoard();
  const t = board.createTask({ title: '慢活', spec: 'slow', assignee: 'claude' }, 'manager');
  board.updateTask(t.id, { status: 'in_progress', result: 'partial r1-ok' });
  assert.equal(isRecoverable(board.task(t.id)), true);
  const r1 = recoverInterrupted(board);
  assert.equal(r1.recovered.length, 1);
  const after = board.task(t.id);
  assert.equal(after.status, 'pending');
  assert.equal(after.claim_state, 'UNCLAIMED');
  assert.equal(after.result, null);
  assert.equal(after.recovery_count, 1);
  assert.equal(after.recovery[0].preserved_result, 'partial r1-ok');
  const r2 = recoverInterrupted(board);
  assert.equal(r2.recovered.length, 0);
  assert.equal(board.task(t.id).recovery_count, 1);
});

test('续派 running 态在重放时复位（不倒灌旧状态）', () => {
  const board = tmpBoard();
  const t = board.createTask({ title: '续派', assignee: 'claude' }, 'manager');
  board.updateTask(t.id, { status: 'done', result: 'first', followup: { message: 'more', state: 'running' } });
  const r = recoverInterrupted(board);
  assert.deepEqual(r.followups, [t.id]);
  assert.equal(board.task(t.id).followup.state, undefined);
});
