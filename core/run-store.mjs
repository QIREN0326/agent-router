// OWNER: FACTORY
// R5 多 run 隔离：每个 run 独占 data/<run>/（run.json + events.jsonl），读写按 run id 严格作用域。
// 红线：id 只允许 [A-Za-z0-9._-]（禁分隔符/..），任何跨 run 写入（runId 不符）直接拒绝——状态不串。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const RUN_STATES = Object.freeze(['running', 'done', 'failed', 'blocked']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const nowIso = () => new Date().toISOString();

export class RunIsolationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RunIsolationError';
    this.code = 'RUN_ISOLATION';
  }
}

export class RunStore {
  constructor({ root = null, now = nowIso } = {}) {
    if (!root) throw new Error('RunStore 需要 root（如 data/）');
    this.root = path.resolve(root);
    this.now = now;
    fs.mkdirSync(this.root, { recursive: true });
  }

  assertId(id) {
    const s = String(id ?? '');
    if (!ID_RE.test(s)) throw new RunIsolationError(`run id 非法: ${JSON.stringify(id)}（只允许 [A-Za-z0-9._-]，禁路径分隔符/..）`);
    return s;
  }

  dirOf(id) { return path.join(this.root, this.assertId(id)); }
  #file(id) { return path.join(this.dirOf(id), 'run.json'); }
  #events(id) { return path.join(this.dirOf(id), 'events.jsonl'); }
  #writeAtomic(file, text) {
    const tmp = `${file}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  }

  create({ id, title = '', owner = 'router', state = 'running', meta = {} } = {}) {
    const rid = this.assertId(id);
    const dir = this.dirOf(rid);
    if (fs.existsSync(this.#file(rid))) throw new RunIsolationError(`run ${rid} 已存在（禁覆盖，换 id 或先归档）`);
    fs.mkdirSync(dir, { recursive: true });
    const run = { runId: rid, title, owner, state, meta, createdAt: this.now(), updatedAt: this.now(), counters: { events: 0 } };
    if (!RUN_STATES.includes(state)) throw new RunIsolationError(`state 非法: ${state}（${RUN_STATES.join('|')}）`);
    this.#writeAtomic(this.#file(rid), JSON.stringify(run, null, 1));
    fs.writeFileSync(this.#events(rid), '');
    return { ...run };
  }

  get(id) {
    const rid = this.assertId(id);
    try {
      const raw = fs.readFileSync(this.#file(rid), 'utf8');
      return JSON.parse(raw);
    } catch { return null; }
  }

  list() {
    try {
      return fs.readdirSync(this.root, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => this.get(d.name))
        .filter(Boolean)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    } catch { return []; }
  }

  update(id, patch = {}, { runId = null, actor = 'router' } = {}) {
    const run = this.get(id);
    if (!run) throw new RunIsolationError(`run ${id} 不存在`);
    if (runId != null && String(runId) !== run.runId) {
      throw new RunIsolationError(`跨 run 写入被拒：目标 ${run.runId}，请求 runId=${runId}`);
    }
    if (patch.runId != null && String(patch.runId) !== run.runId) {
      throw new RunIsolationError(`禁改 runId（${run.runId} ≠ ${patch.runId}）`);
    }
    if (patch.state != null && !RUN_STATES.includes(patch.state)) throw new RunIsolationError(`state 非法: ${patch.state}`);
    const next = {
      ...run,
      ...patch,
      runId: run.runId,
      createdAt: run.createdAt,
      counters: { ...run.counters, ...(patch.counters || {}) },
      updatedAt: this.now(),
      updatedBy: actor
    };
    this.#writeAtomic(this.#file(run.runId), JSON.stringify(next, null, 1));
    return next;
  }

  appendEvent(id, { type = 'event', actor = 'router', payload = null } = {}) {
    const run = this.get(id);
    if (!run) throw new RunIsolationError(`run ${id} 不存在`);
    const seq = (run.counters?.events || 0) + 1;
    const row = { seq, runId: run.runId, type, actor, payload, at: this.now() };
    fs.appendFileSync(this.#events(run.runId), JSON.stringify(row) + '\n', 'utf8');
    this.update(run.runId, { counters: { events: seq } }, { runId: run.runId, actor });
    return row;
  }

  events(id) {
    try {
      return fs.readFileSync(this.#events(id), 'utf8').split(/\r?\n/).filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  /** 隔离体检：每个 run 的事件必须全部 runId 自洽。 */
  isolationReport() {
    return this.list().map(r => ({
      runId: r.runId, state: r.state, events: this.events(r.runId).length,
      selfConsistent: this.events(r.runId).every(e => e.runId === r.runId)
    }));
  }
}
