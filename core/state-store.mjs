// 状态存储抽象 + 影子双写骨架（M1）。
// Alma original（无上游派生）；影子写体的形状参照 core/board.mjs 的快照结构。
//
// M1 的边界（写死，别越界）：
//   · 旧 Board 仍是**唯一真源**。本文件不参与读路径：任何 agent 看到的都是 Board 内存态。
//   · 影子只写不读：把 Board 事件追加成 JSONL（每行一条记录），读回只用于对拍/探针。
//   · 开关关闭 = 零残留：不建目录、不写文件、不挂监听（默认关闭）。
//   · 这是 M2「状态面迁移」的接缝：StateStore 接口先立，M2 才允许把读路径切过去。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const SHADOW_SCHEMA = 'alma-state-shadow/v1';

/** 开关：ROUTER_STATE_SHADOW=1 才启用影子；目录 ROUTER_STATE_SHADOW_DIR（缺省 <root>/data/shadow）。 */
export function shadowEnabled(env = process.env) {
  const raw = String(env.ROUTER_STATE_SHADOW ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'on' || raw === 'true';
}

export function shadowDir(env = process.env, root = process.cwd()) {
  const custom = String(env.ROUTER_STATE_SHADOW_DIR ?? '').trim();
  return path.resolve(custom || path.join(root, 'data', 'shadow'));
}

/**
 * 状态存储接口（M2 的接缝）。旧 Board 是唯一实现；新实现到位前，读路径一律走 Board。
 * 只声明语义，不做默认行为——故意留薄。
 */
export class StateStore {
  /* eslint-disable no-unused-vars */
  task(id) { throw new Error('StateStore.task() is not implemented'); }
  tasks() { throw new Error('StateStore.tasks() is not implemented'); }
  messages() { throw new Error('StateStore.messages() is not implemented'); }
  /* eslint-enable no-unused-vars */
}

/** 旧 Board 适配器：把内存 Board 包成 StateStore 形状（读仍是 Board，零行为变化）。 */
export function legacyBoardStore(board) {
  return {
    kind: 'legacy-board',
    task: id => board.task(id),
    tasks: () => board.tasks,
    messages: () => board.messages,
    finished: () => board.finished ?? null
  };
}

const recordOf = (type, payload, seq) => ({ schema: SHADOW_SCHEMA, seq, type, at: new Date().toISOString(), payload });

/**
 * 影子写体：只追加写 JSONL，从不读、从不回灌、从不影响主流程（任何异常都吞掉）。
 * @param {{dir?: string, env?: NodeJS.ProcessEnv, clock?: () => Date, file?: string}} opts
 */
export function createShadowWriter({ dir = null, env = process.env, clock = () => new Date(), file = null } = {}) {
  const baseDir = dir || shadowDir(env);
  const target = file || path.join(baseDir, `shadow-${clock().toISOString().slice(0, 10)}.jsonl`);
  let seq = 0;
  let writes = 0;
  let failures = 0;

  const write = (type, payload) => {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.appendFileSync(target, `${JSON.stringify(recordOf(type, payload, ++seq))}\n`, 'utf8');
      writes += 1;
      return true;
    } catch {
      failures += 1; // 影子失败绝不反噬主流程
      return false;
    }
  };

  return {
    kind: 'shadow-writer',
    file: target,
    dir: path.dirname(target),
    get stats() { return { writes, failures, seq }; },
    write
  };
}

/** 读回影子记录（只给对拍/探针用，绝不在生产读路径上）。 */
export function readShadowRecords(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
}

/**
 * 把 Board 挂到影子上：事件 → 追加记录。返回 detach（用于测试与秒级回滚）。
 * 关闭时返回 { attached:false }，且不建目录、不挂监听。
 */
export function attachShadow(board, { enabled = shadowEnabled(), dir = null, env = process.env, clock = () => new Date(), writer = null } = {}) {
  if (!enabled) return { attached: false, reason: 'shadow-disabled' };
  const sink = writer || createShadowWriter({ dir, env, clock });
  const onTask = task => sink.write('task', { task });
  const onMessage = msg => sink.write('message', { message: msg });
  const onFinished = finished => sink.write('finished', { finished });
  const reset = () => sink.write('reset', { reason: 'board-reloaded' });

  board.on('task:created', onTask);
  board.on('task:updated', onTask);
  board.on('message', onMessage);
  board.on('finished', onFinished);
  if (board.once) board.once('reset', reset);
  sink.write('attach', { at: clock().toISOString(), nonce: crypto.randomBytes(4).toString('hex') });

  return {
    attached: true,
    writer: sink,
    file: sink.file,
    detach() {
      board.off('task:created', onTask);
      board.off('task:updated', onTask);
      board.off('message', onMessage);
      board.off('finished', onFinished);
      if (board.off) board.off('reset', reset);
      return sink.stats;
    }
  };
}

/**
 * 影子写探针（M1 验收用）：写一条任务、一条消息、一条结束，读回并逐条比对。
 * 不碰真实 Board，只用一个最小事件发射器。
 * @returns {{ok: boolean, records: number, types: string[], problems: string[], file: string}}
 */
export function shadowProbe({ dir, clock = () => new Date() } = {}) {
  const emitter = new EventEmitter();
  const writer = createShadowWriter({ dir, clock });
  const attached = attachShadow(emitter, { enabled: true, writer, clock });
  const task = { id: 'T1', title: 'probe', assignee: 'probe-seat', status: 'pending' };
  const message = { id: 'M1', from: 'manager', to: '*', content: 'probe' };
  const finished = { summary: 'probe done', by: 'manager' };
  emitter.emit('task:created', task);
  emitter.emit('task:updated', { ...task, status: 'done' }, 'pending');
  emitter.emit('message', message);
  emitter.emit('finished', finished);
  attached.detach();

  const records = readShadowRecords(writer.file);
  const types = records.map(r => r.type);
  const problems = [];
  if (!records.length) problems.push('no shadow records written');
  for (const type of ['attach', 'task', 'message', 'finished']) {
    if (!types.includes(type)) problems.push(`missing record type: ${type}`);
  }
  const taskRecords = records.filter(r => r.type === 'task').map(r => r.payload.task);
  if (taskRecords.length !== 2) problems.push(`expected 2 task records, got ${taskRecords.length}`);
  if (taskRecords[1] && taskRecords[1].status !== 'done') problems.push('task update did not round-trip its status');
  const msg = records.find(r => r.type === 'message')?.payload?.message;
  if (!msg || msg.id !== message.id) problems.push('message did not round-trip');
  return { ok: problems.length === 0, records: records.length, types: [...new Set(types)], problems, file: writer.file };
}
