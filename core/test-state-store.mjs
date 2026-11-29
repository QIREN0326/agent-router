// 状态存储抽象 + 影子双写骨架单测（M1 ②）。
// 验收口径（spec M1 验收）：影子写探针绿（写→读回一致）；开关关闭零残留；只写不读（Board 仍是真源）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  attachShadow, createShadowWriter, readShadowRecords, shadowProbe,
  shadowEnabled, shadowDir, legacyBoardStore, SHADOW_SCHEMA
} from './state-store.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-store-'));

test('影子写探针：写 → 读回一致（attach/task/message/finished 四类记录齐）', () => {
  const dir = tmpDir();
  const probe = shadowProbe({ dir });
  assert.equal(probe.ok, true, probe.problems.join('; '));
  assert.deepEqual(probe.types.sort(), ['attach', 'finished', 'message', 'task']);
  const records = readShadowRecords(probe.file);
  assert.ok(records.every(r => r.schema === SHADOW_SCHEMA), '每条记录都带 schema 版本');
  assert.deepEqual(records.map(r => r.seq), records.map((_, i) => i + 1), 'seq 单调递增');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('开关关闭 = 零残留：不建目录、不挂监听', () => {
  const dir = path.join(tmpDir(), 'never-created');
  const board = new EventEmitter();
  const res = attachShadow(board, { enabled: false, dir });
  assert.equal(res.attached, false);
  assert.equal(res.reason, 'shadow-disabled');
  assert.equal(fs.existsSync(dir), false);
  assert.equal(board.listenerCount('task:created'), 0);
  assert.equal(shadowEnabled({}), false);
  assert.equal(shadowEnabled({ ROUTER_STATE_SHADOW: '1' }), true);
  assert.equal(shadowEnabled({ ROUTER_STATE_SHADOW: 'off' }), false);
  assert.equal(shadowDir({ ROUTER_STATE_SHADOW_DIR: dir }, '/ignored'), path.resolve(dir));
});

test('只写不读：影子从不回灌 Board —— detach 后不再写，Board 事件仍然自主流转', () => {
  const dir = tmpDir();
  const board = new EventEmitter();
  const seen = [];
  board.on('task:created', t => seen.push(t.id)); // 业务监听照常
  const writer = createShadowWriter({ dir });
  const attached = attachShadow(board, { enabled: true, writer });
  board.emit('task:created', { id: 'T1', status: 'pending' });
  const stats = attached.detach();
  board.emit('task:created', { id: 'T2', status: 'pending' });
  assert.equal(stats.writes, 2, 'attach + 一条任务 = 两次写');
  const records = readShadowRecords(writer.file);
  assert.equal(records.filter(r => r.type === 'task').length, 1, 'detach 之后不再追加');
  assert.deepEqual(seen, ['T1', 'T2'], 'Board 事件不受影子影响');
  // 读路径仍走旧 Board：适配器只暴露读方法，不暴露写
  const fake = { task: id => ({ id }), tasks: [{ id: 'T1' }], messages: [], finished: null };
  const store = legacyBoardStore(fake);
  assert.equal(store.kind, 'legacy-board');
  assert.equal(store.task('T1').id, 'T1');
  assert.equal(store.tasks().length, 1);
  assert.equal(typeof store.save, 'undefined', 'M1 不允许影子参与写路径');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('影子失败不反噬主流程（目录不可写时 fail-open）', () => {
  const dir = tmpDir();
  const writer = createShadowWriter({ dir });
  const before = writer.stats;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(dir, 'not a directory', 'utf8'); // 让 mkdir 必然失败
  const ok = writer.write('task', { task: { id: 'T1' } });
  assert.equal(ok, false);
  assert.equal(writer.stats.failures, before.failures + 1);
  fs.rmSync(dir, { force: true });
});
