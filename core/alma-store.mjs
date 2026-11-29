// Alma 原生状态源（M2）：文件任务图存储 + 双写对拍底座。
// Alma original（无上游派生）；接口形状对齐 core/board.mjs（Board 兼容面），供 MCP 直连与 callTool 原样复用。
//
// M2 的边界（写死）：
//   · 旧 Board 仍是运行时真源（prod 线不变）；本文件是「新状态源」，经 DualBoard 双写保持一致。
//   · 单一状态文件 state.json（原子 rename 写）+ 事件账 events.jsonl（追加，重建依据）。
//   · 多进程写靠 .lock 目录互斥（mkdir 原子占位 + 过期抢锁），满足「原子 rename＋单写者收敛」纪律。
//   · 开关：ROUTER_STATE=legacy|alma（读路径二选一，legacy 必须永远可用 = 回滚总表登记项）。
//   · 关闭态零残留：不建目录不写文件（只有被构造时才落盘）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const STATE_SCHEMA = 'alma-state/v1';
const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 3000;

const now = () => new Date().toISOString();

/** 状态源读路径开关：legacy（默认，读旧 Board）| alma（读新状态源）。未知值显式报错。 */
export function stateSourceMode(env = process.env) {
  const raw = String(env.ROUTER_STATE ?? '').trim().toLowerCase();
  if (!raw || raw === 'legacy') return 'legacy';
  if (raw === 'alma') return 'alma';
  throw new Error(`ROUTER_STATE 只能是 legacy 或 alma（收到 "${raw}"）`);
}

/** 新状态源目录：ROUTER_STATE_DIR 或 <root>/data/alma-state（data/ 已 gitignore）。 */
export function stateDir(env = process.env, root = process.cwd()) {
  const custom = String(env.ROUTER_STATE_DIR ?? '').trim();
  return path.resolve(custom || path.join(root, 'data', 'alma-state'));
}

/**
 * 新状态源：Board 兼容面（task/tasks/messages/createTask/updateTask/sendMessage/inbox/finish）。
 * 事件与 core/board.mjs 完全同名同参（task:created / task:updated(task,prev) / message / finished）。
 */
export class AlmaStore extends EventEmitter {
  /** @param {string} dir 状态目录；含 state.json（快照）与 events.jsonl（事件账） */
  constructor(dir, { clock = () => new Date() } = {}) {
    super();
    this.dir = dir;
    this.clock = clock;
    this.stateFile = path.join(dir, 'state.json');
    this.eventsFile = path.join(dir, 'events.jsonl');
    this.lockDir = path.join(dir, '.lock');
    this._load();
  }

  _load() {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { /* 无快照则重建 */ }
    if (!data) data = this._rebuildFromEvents();
    this.seq = data?.seq || { task: 0, msg: 0 };
    this.tasks = data?.tasks || [];
    this.messages = data?.messages || [];
    this.finished = data?.finished || null;
    this.writes = 0;
  }

  _rebuildFromEvents() {
    let text = '';
    try { text = fs.readFileSync(this.eventsFile, 'utf8'); } catch { return null; }
    const data = { seq: { task: 0, msg: 0 }, tasks: [], messages: [] };
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const p = rec.payload || {};
      if (rec.type === 'task:created' || rec.type === 'task:updated') {
        const i = data.tasks.findIndex(t => t.id === p.task.id);
        if (i >= 0) data.tasks[i] = p.task; else data.tasks.push(p.task);
      } else if (rec.type === 'message') {
        if (!data.messages.some(m => m.id === p.message.id)) data.messages.push(p.message);
      } else if (rec.type === 'finished') {
        data.finished = p.finished;
      }
    }
    for (const t of data.tasks) {
      const n = Number(String(t.id).replace(/^T/, '')) || 0;
      if (n > data.seq.task) data.seq.task = n;
    }
    for (const m of data.messages) {
      const n = Number(String(m.id).replace(/^M/, '')) || 0;
      if (n > data.seq.msg) data.seq.msg = n;
    }
    return data;
  }

  /** mkdir 原子占位互斥；过期锁（>5s）抢夺。写路径全部经此。 */
  _withLock(fn) {
    fs.mkdirSync(this.dir, { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        fs.mkdirSync(this.lockDir);
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let age = Infinity;
        try { age = Date.now() - fs.statSync(this.lockDir).mtimeMs; } catch { /* 锁刚释放，重试 */ }
        if (age > LOCK_STALE_MS) { try { fs.rmdirSync(this.lockDir); } catch { /* 并发抢夺，重试 */ } }
        else if (Date.now() > deadline) throw new Error('alma-store: 写锁等待超时');
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try { return fn(); }
    finally { try { fs.rmdirSync(this.lockDir); } catch { /* 已被过期抢夺 */ } }
  }

  _persist(type, payload) {
    const self = this;
    this._withLock(() => {
      self.writes += 1;
      const rec = { schema: STATE_SCHEMA, seq: self.writes, type, at: self.clock().toISOString(), payload };
      fs.appendFileSync(self.eventsFile, `${JSON.stringify(rec)}\n`, 'utf8');
      const tmp = `${self.stateFile}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        schema: STATE_SCHEMA,
        seq: self.seq,
        tasks: self.tasks,
        messages: self.messages,
        ...(self.finished ? { finished: self.finished } : {})
      }, null, 1));
      for (let i = 0; ; i++) {
        try { fs.renameSync(tmp, self.stateFile); break; }
        catch (e) { if (i >= 20) { try { fs.unlinkSync(tmp); } catch {} throw e; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
      }
    });
  }

  task(id) { return this.tasks.find(t => t.id === id) || null; }

  /** id 可由双写的真源指定（DualBoard 传旧 Board 定下的 ID，保证两侧 ID 同步）。 */
  createTask({ title, spec = '', assignee, blocked_by = [], isolated = false, id = null, created_at = null }, by) {
    const task = {
      id: id || `T${++this.seq.task}`, title, spec, assignee, blocked_by, isolated: !!isolated,
      status: 'pending', result: null, artifacts: [], created_by: by, created_at: created_at || now(), updated_at: now()
    };
    const n = Number(String(task.id).replace(/^T/, '')) || 0;
    if (n > this.seq.task) this.seq.task = n;
    this.tasks.push(task);
    this._persist('task:created', { task });
    this.emit('task:created', task);
    return task;
  }

  updateTask(id, patch, by = 'router') {
    const task = this.task(id);
    if (!task) return null;
    const prev = task.status;
    Object.assign(task, patch, { updated_at: now(), updated_by: by });
    if (patch.status === 'in_progress' && !task.started_at) task.started_at = now();
    if (['done', 'failed'].includes(patch.status) && prev !== patch.status) task.finished_at = now();
    this._persist('task:updated', { task, prev });
    this.emit('task:updated', task, prev);
    return task;
  }

  /** id/ts 可由真源指定（同 createTask 的 ID 同步纪律）。 */
  sendMessage({ from, to, content, task_id = null, id = null, ts = null }) {
    const msg = { id: id || `M${++this.seq.msg}`, from, to, task_id, content, read: false, ts: ts || now() };
    const n = Number(String(msg.id).replace(/^M/, '')) || 0;
    if (n > this.seq.msg) this.seq.msg = n;
    this.messages.push(msg);
    this._persist('message', { message: msg });
    this.emit('message', msg);
    return msg;
  }

  /** 语义与 Board.inbox 一致：广播（to="*"）按收件人分别记 readBy。 */
  inbox(name, { unreadOnly = false, markRead = true } = {}) {
    const isRead = m => (m.to === '*' ? (m.readBy || []).includes(name) : m.read);
    const mine = this.messages.filter(m => (m.to === name || m.to === '*') && m.from !== name && (!unreadOnly || !isRead(m)));
    if (markRead && mine.some(m => !isRead(m))) {
      for (const m of mine) {
        if (m.to === '*') m.readBy = [...new Set([...(m.readBy || []), name])];
        else m.read = true;
      }
      this._persist('inbox:read', { reader: name });
    }
    return mine;
  }

  finish(summary, by) {
    this.finished = { summary, at: now(), by };
    this._persist('finished', { finished: this.finished });
    this.emit('finished', this.finished);
  }

  /** 只读对拍视图（scripts/state-compare.mjs 消费）：与 board.json 快照同构。 */
  snapshot() {
    return {
      schema: STATE_SCHEMA,
      seq: { ...this.seq },
      tasks: this.tasks.map(t => ({ ...t })),
      messages: this.messages.map(m => ({ ...m })),
      ...(this.finished ? { finished: { ...this.finished } } : {})
    };
  }
}

/**
 * 双写板（M2 影子读对拍底座）：写同时落旧 Board（真源）与 AlmaStore（新源），
 * 读按 ROUTER_STATE 二选一。新源写失败 fail-open（计数并回调），绝不反噬真源。
 * 事件沿真源（旧 Board）广播，调度器/主代理零改动。
 */
export function createDualBoard({ legacy, next, mode = stateSourceMode(), onShadowError = null }) {
  let shadowFailures = 0;
  const runNext = fn => {
    try { return fn(); }
    catch (e) { shadowFailures += 1; try { onShadowError?.(e); } catch { /* 回调失败也不反噬 */ } return null; }
  };
  return {
    kind: 'dual-board',
    mode,
    get stats() { return { shadowFailures }; },
    // —— 读路径（按 mode 分流）——
    get tasks() { return mode === 'alma' ? next.tasks : legacy.tasks; },
    get messages() { return mode === 'alma' ? next.messages : legacy.messages; },
    get finished() { return mode === 'alma' ? next.finished : legacy.finished; },
    task: id => (mode === 'alma' ? next.task(id) : legacy.task(id)),
    inbox: (name, opts) => (mode === 'alma' ? next.inbox(name, opts) : legacy.inbox(name, opts)),
    // —— 写路径（双写；真源先写、返回值以真源为准）——
    createTask(args, by) {
      const t = legacy.createTask(args, by);
      runNext(() => next.createTask({ ...args, id: t.id, created_at: t.created_at }, by));
      return t;
    },
    updateTask(id, patch, by) {
      const t = legacy.updateTask(id, patch, by);
      runNext(() => next.updateTask(id, patch, by));
      return t;
    },
    sendMessage(args) {
      const m = legacy.sendMessage(args);
      runNext(() => next.sendMessage({ ...args, id: m.id, ts: m.ts }));
      return m;
    },
    finish(summary, by) {
      legacy.finish(summary, by);
      runNext(() => next.finish(summary, by));
    },
    // —— 事件与生命周期透传真源 ——
    on: (...a) => legacy.on(...a),
    off: (...a) => legacy.off(...a),
    once: (...a) => legacy.once(...a),
    emit: (...a) => legacy.emit(...a)
  };
}
