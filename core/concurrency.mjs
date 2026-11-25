// OWNER: FACTORY
// R2 并发正确性内核：双锁认领（checkout/execution 同一条 UPDATE）· 半释放守卫 · fencing ·
// wake 合并（taskId 为键，保留最新 payload + merges 计数）· 过期清扫 · 悬空认领审计。
//
// 不变量（实现层不可绕）：
//   1. 任何认领路径只写一条 UPDATE，checkout_run_id 与 execution_run_id 同时写成同一 runId；
//   2. 没有裸 release()；finalize() 只接受 done|handed_off，其它一律 HalfReleaseError；
//   3. 终态写入必须持有 execution_run_id（fencing），旧 owner 命中 0 行 → ClaimLostError；
//   4. 清扫只把「已过期」的 CLAIMED 转 STEALABLE，未过期不可窃取。
import pgPkg from 'pg';

const { Pool } = pgPkg;

export const TERMINAL_OUTCOMES = Object.freeze(['done', 'handed_off']);
const CLAIM_STATE_OF = Object.freeze({ done: 'COMPLETED', handed_off: 'HANDED_OFF' });

export class HalfReleaseError extends Error {
  constructor(message = '半释放被拒：终态只能是 done / handed_off（不存在只写一把锁或只改状态的路径）') {
    super(message);
    this.name = 'HalfReleaseError';
    this.code = 'HALF_RELEASE';
  }
}

export class ClaimLostError extends Error {
  constructor(message, detail = null) {
    super(message);
    this.name = 'ClaimLostError';
    this.code = 'CLAIM_LOST';
    this.detail = detail;
  }
}

const toId = id => {
  const n = Number(String(id).startsWith('T') ? String(id).slice(1) : id);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const iso = v => (v == null ? null : (v instanceof Date ? v.toISOString() : String(v)));

export function rowToTask(row) {
  if (!row) return null;
  return {
    id: `T${row.id}`,
    title: row.title,
    status: row.status,
    claim_state: row.claim_state,
    checkout_run_id: row.checkout_run_id || null,
    execution_run_id: row.execution_run_id || null,
    lease_owner: row.lease_owner || null,
    lease_expires_at: iso(row.lease_expires_at),
    assignee: row.assignee,
    result: row.result ?? null,
    version: row.version,
    started_at: iso(row.started_at),
    finished_at: iso(row.finished_at)
  };
}

/** wake 队列：同一 taskId 多次唤醒合并为一条（保留最新 payload + merges 计数）。 */
export class WakeQueue {
  constructor({ maxEntries = 0 } = {}) {
    this.map = new Map();
    this.maxEntries = Math.max(0, Number(maxEntries) || 0);
    this.stats = { pushed: 0, merged: 0, drained: 0, dropped: 0 };
  }

  push(taskId, { reason = 'wake', payload = null } = {}, now = Date.now()) {
    const key = String(taskId);
    this.stats.pushed++;
    const cur = this.map.get(key);
    if (cur) {
      cur.merges++;
      cur.updatedAt = now;
      cur.payload = payload === null ? cur.payload : payload; // 保留最新 payload
      if (!cur.reasons.includes(reason)) cur.reasons.push(reason);
      this.stats.merged++;
      return { merged: true, key, merges: cur.merges };
    }
    this.map.set(key, { taskId: key, reasons: [reason], payload, merges: 0, createdAt: now, updatedAt: now });
    if (this.maxEntries && this.map.size > this.maxEntries) {
      // 上限：淘汰最旧条目（显式计数，不静默丢弃）
      const oldest = [...this.map.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0][0];
      this.map.delete(oldest);
      this.stats.dropped++;
    }
    return { merged: false, key, merges: 0 };
  }

  get size() { return this.map.size; }

  peek() { return [...this.map.values()].sort((a, b) => a.createdAt - b.createdAt); }

  /** 取走一批（清空队列），供派发端批量消费。 */
  takeWakes() {
    const items = this.peek();
    this.map.clear();
    this.stats.drained += items.length;
    return items;
  }

  drain() { return this.takeWakes(); }
}

/**
 * 认领协调器：所有认领/终态都经 adapter，自身只在成功时喂 wake。
 * adapter 必须实现 claimNext / claim / finalize / listClaims / sweepExpired。
 */
export class ClaimCoordinator {
  constructor({ adapter, runId, leaseSeconds = 60, wake = null } = {}) {
    if (!adapter) throw new Error('ClaimCoordinator 需要 adapter');
    if (!runId) throw new Error('ClaimCoordinator 需要 runId');
    this.adapter = adapter;
    this.runId = String(runId);
    this.leaseSeconds = Math.max(0, Number(leaseSeconds) || 0);
    this.wake = wake || new WakeQueue();
  }

  /** 任务板事件 → wake（task:created / task:updated 均以 taskId 去重合并）。 */
  attachBoard(board) {
    if (!board || typeof board.on !== 'function') throw new Error('attachBoard 需要 EventEmitter 任务板');
    board.on('task:created', task => this.wake.push(task.id, { reason: 'board:created', payload: { status: task.status } }));
    board.on('task:updated', (task, prev) => this.wake.push(task.id, { reason: 'board:updated', payload: { status: task.status, prev } }));
    this.board = board;
    return this;
  }

  async claimNext({ route = null } = {}) {
    const task = await this.adapter.claimNext({ runId: this.runId, route, leaseSeconds: this.leaseSeconds });
    if (task) this.wake.push(task.id, { reason: 'claim:acquired', payload: { route } });
    return task;
  }

  async claim(taskId, { route = null } = {}) {
    const task = await this.adapter.claim(taskId, { runId: this.runId, route, leaseSeconds: this.leaseSeconds });
    if (task) this.wake.push(task.id, { reason: 'claim:acquired', payload: { route } });
    return task;
  }

  /** 唯一终态入口：half release 在接口层即不可达。 */
  async finalize(taskId, { status = 'done', result = null } = {}) {
    if (!TERMINAL_OUTCOMES.includes(status)) throw new HalfReleaseError(`finalize 拒绝 ${JSON.stringify(status)}`);
    const task = await this.adapter.finalize(taskId, { runId: this.runId, status, result });
    this.wake.push(task.id, { reason: 'claim:finalized', payload: { status } });
    return task;
  }

  async listClaims() { return this.adapter.listClaims(); }

  async sweepExpired(limit = 10) { return this.adapter.sweepExpired({ runId: this.runId, limit }); }

  takeWakes() { return this.wake.takeWakes(); }

  async close() { if (typeof this.adapter.close === 'function') await this.adapter.close(); }
}

/** 内存适配器：语义与 PG 版逐条对齐（单测/预检用，不碰库）。 */
export class MemoryClaimAdapter {
  constructor({ tasks = [] } = {}) {
    this.seq = 0;
    this.rows = new Map();
    this.lock = Promise.resolve(); // 串行化，模拟单语句原子性
    for (const t of tasks) this.addTask(t);
  }

  addTask({ title = 'task', assignee = 'unassigned', status = 'pending' } = {}) {
    const id = ++this.seq;
    this.rows.set(id, {
      id, title, assignee, status, claim_state: 'UNCLAIMED',
      checkout_run_id: null, execution_run_id: null, lease_owner: null,
      lease_expires_at: null, result: null, version: 0, started_at: null, finished_at: null
    });
    return rowToTask(this.rows.get(id));
  }

  /** 所有写操作排队执行，等价于一条 UPDATE 的原子性。 */
  #atomic(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  async claimNext({ runId, leaseSeconds = 60 } = {}) {
    return this.#atomic(() => {
      const now = Date.now();
      const row = [...this.rows.values()].find(r =>
        r.status === 'pending' && (!r.lease_expires_at || new Date(r.lease_expires_at).getTime() <= now));
      if (!row) return null;
      return rowToTask(this.#applyClaim(row, runId, leaseSeconds));
    });
  }

  async claim(taskId, { runId, leaseSeconds = 60 } = {}) {
    return this.#atomic(() => {
      const n = toId(taskId);
      const row = n && this.rows.get(n);
      const now = Date.now();
      if (!row || row.status !== 'pending' || (row.lease_expires_at && new Date(row.lease_expires_at).getTime() > now)) return null;
      return rowToTask(this.#applyClaim(row, runId, leaseSeconds));
    });
  }

  #applyClaim(row, runId, leaseSeconds) {
    // 双锁同写：单条赋值块，不存在只写一把锁的分支
    row.status = 'in_progress';
    row.claim_state = 'CLAIMED';
    row.checkout_run_id = runId;
    row.execution_run_id = runId;
    row.lease_owner = runId;
    row.lease_expires_at = new Date(Date.now() + Math.max(0, Number(leaseSeconds)) * 1000);
    row.version++;
    row.started_at = row.started_at || new Date();
    return row;
  }

  async finalize(taskId, { runId, status = 'done', result = null } = {}) {
    if (!TERMINAL_OUTCOMES.includes(status)) throw new HalfReleaseError(`finalize 拒绝 ${JSON.stringify(status)}`);
    return this.#atomic(() => {
      const n = toId(taskId);
      const row = n && this.rows.get(n);
      if (!row) throw new ClaimLostError(`T${n} 不存在`, { reason: 'not-found' });
      if (row.claim_state !== 'CLAIMED' || row.execution_run_id !== runId) {
        throw new ClaimLostError(`T${n} 的终态写入被 fencing 拒绝（holder=${row.execution_run_id ?? 'null'}）`, {
          reason: row.claim_state !== 'CLAIMED' ? 'not-claimed' : 'fenced', holder: row.execution_run_id ?? null
        });
      }
      row.status = 'done';
      row.claim_state = CLAIM_STATE_OF[status];
      row.result = result == null ? null : String(result);
      row.checkout_run_id = null;
      row.execution_run_id = null;
      row.lease_owner = null;
      row.lease_expires_at = null;
      row.version++;
      row.finished_at = new Date();
      return rowToTask(row);
    });
  }

  async sweepExpired({ limit = 10 } = {}) {
    return this.#atomic(() => {
      const now = Date.now();
      const out = [];
      for (const row of this.rows.values()) {
        if (out.length >= Math.max(1, Number(limit) || 10)) break;
        if (row.status === 'in_progress' && row.claim_state === 'CLAIMED' && row.lease_expires_at
          && new Date(row.lease_expires_at).getTime() <= now) {
          row.status = 'pending';
          row.claim_state = 'STEALABLE';
          row.checkout_run_id = null;
          row.execution_run_id = null;
          row.lease_owner = null;
          row.lease_expires_at = null;
          row.version++;
          out.push(rowToTask(row));
        }
      }
      return out;
    });
  }

  async listClaims() {
    return [...this.rows.values()].map(rowToTask);
  }

  async close() {}
}

/** PG 适配器：认领 = 一条 UPDATE（双锁同写）+ 同事务事件，零双领由 SKIP LOCKED 保证。 */
export class PgClaimAdapter {
  constructor({ connectionString = null, pool = null, max = 4 } = {}) {
    this.pool = pool || new Pool({ connectionString: connectionString || process.env.ROUTER_PG_URL, max });
  }

  async #tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async claimNext({ runId, route = null, leaseSeconds = 60 } = {}) {
    if (!runId) throw new Error('claimNext 需要 runId');
    const secs = Math.max(0, Number(leaseSeconds) || 0);
    return this.#tx(async client => {
      const { rows } = await client.query(
        `UPDATE router_tickets SET
            status='in_progress', claim_state='CLAIMED',
            checkout_run_id=$1, execution_run_id=$1, lease_owner=$1,
            lease_expires_at = now() + ($2::int * interval '1 second'),
            version=version+1, updated_at=now(), updated_by=$1,
            started_at=COALESCE(started_at, now())
          WHERE id = (
            SELECT id FROM router_tickets
            WHERE status='pending' AND (lease_expires_at IS NULL OR lease_expires_at < now())
            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
          )
          RETURNING *`, [runId, secs]);
      const row = rows[0];
      if (!row) return null;
      await client.query(
        'INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,$2,$3,$4::jsonb)',
        [row.id, 'claim:acquired', runId, JSON.stringify({ route, leaseSeconds: secs })]);
      return rowToTask(row);
    });
  }

  async claim(taskId, { runId, route = null, leaseSeconds = 60 } = {}) {
    const n = toId(taskId);
    if (!n || !runId) throw new Error('claim 需要有效 taskId 与 runId');
    const secs = Math.max(0, Number(leaseSeconds) || 0);
    return this.#tx(async client => {
      const { rows } = await client.query(
        `UPDATE router_tickets SET
            status='in_progress', claim_state='CLAIMED',
            checkout_run_id=$2, execution_run_id=$2, lease_owner=$2,
            lease_expires_at = now() + ($3::int * interval '1 second'),
            version=version+1, updated_at=now(), updated_by=$2,
            started_at=COALESCE(started_at, now())
          WHERE id=$1 AND status='pending' AND (lease_expires_at IS NULL OR lease_expires_at < now())
          RETURNING *`,
        [n, runId, secs]);
      const row = rows[0];
      if (!row) return null;
      await client.query(
        'INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,$2,$3,$4::jsonb)',
        [row.id, 'claim:acquired', runId, JSON.stringify({ route, leaseSeconds: secs })]);
      return rowToTask(row);
    });
  }

  async finalize(taskId, { runId, status = 'done', result = null } = {}) {
    if (!TERMINAL_OUTCOMES.includes(status)) throw new HalfReleaseError(`finalize 拒绝 ${JSON.stringify(status)}`);
    const n = toId(taskId);
    if (!n || !runId) throw new Error('finalize 需要有效 taskId 与 runId');
    return this.#tx(async client => {
      const { rows } = await client.query(
        `UPDATE router_tickets SET
            status='done', claim_state=$3, result=$4,
            checkout_run_id=NULL, execution_run_id=NULL,
            lease_owner=NULL, lease_expires_at=NULL,
            version=version+1, updated_at=now(), updated_by=$2,
            finished_at=COALESCE(finished_at, now())
          WHERE id=$1 AND execution_run_id=$2 AND claim_state='CLAIMED'
          RETURNING *`, [n, runId, CLAIM_STATE_OF[status], result]);
      if (!rows[0]) {
        const cur = (await client.query('SELECT execution_run_id, claim_state FROM router_tickets WHERE id=$1', [n])).rows[0];
        if (!cur) throw new ClaimLostError(`T${n} 不存在`, { reason: 'not-found' });
        throw new ClaimLostError(`T${n} 的终态写入被 fencing 拒绝（holder=${cur.execution_run_id ?? 'null'}）`, {
          reason: cur.claim_state !== 'CLAIMED' ? 'not-claimed' : 'fenced', holder: cur.execution_run_id ?? null
        });
      }
      const row = rows[0];
      await client.query(
        'INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,$2,$3,$4::jsonb)',
        [row.id, 'claim:finalized', runId, JSON.stringify({
          status,
          claim_state: row.claim_state,
          elapsedMs: row.started_at && row.finished_at ? new Date(row.finished_at) - new Date(row.started_at) : null
        })]);
      return rowToTask(row);
    });
  }

  async sweepExpired({ runId = 'sweeper', limit = 10 } = {}) {
    return this.#tx(async client => {
      const { rows } = await client.query(
        `WITH expired AS (
            SELECT id FROM router_tickets
            WHERE status='in_progress' AND claim_state='CLAIMED'
              AND lease_expires_at IS NOT NULL AND lease_expires_at < now()
            ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED
          )
          UPDATE router_tickets t SET
            status='pending', claim_state='STEALABLE',
            checkout_run_id=NULL, execution_run_id=NULL,
            lease_owner=NULL, lease_expires_at=NULL,
            version=version+1, updated_at=now(), updated_by=$1
          FROM expired WHERE t.id = expired.id
          RETURNING t.*`, [runId, Math.max(1, Number(limit) || 10)]);
      for (const row of rows) {
        await client.query(
          'INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,$2,$3,$4::jsonb)',
          [row.id, 'claim:swept', runId, JSON.stringify({ reason: 'lease-expired' })]);
      }
      return rows.map(rowToTask);
    });
  }

  async listClaims() {
    const { rows } = await this.pool.query(
      `SELECT id, title, status, claim_state, checkout_run_id, execution_run_id, lease_owner,
              lease_expires_at, result, version, started_at, finished_at
         FROM router_tickets ORDER BY id`);
    return rows.map(rowToTask);
  }

  async close() { await this.pool.end().catch(() => {}); }
}

/**
 * 审计三查（纯函数，入参 = listClaims() 行）：
 *   ① 悬空 CLAIMED（claim_state=CLAIMED 但 status 非 in_progress 或已 finished）；
 *   ② 双锁不一致（CLAIMED 双锁必须同时存在且相等；非 CLAIMED 必须双空）；
 *   ③ 终态错配（COMPLETED/HANDED_OFF ⇔ status=done）。
 */
export function auditClaims(rows = []) {
  const danglingClaimed = [];
  const brokenLocks = [];
  const terminalMismatch = [];
  const terminal = new Set(['COMPLETED', 'HANDED_OFF']);
  for (const r of rows) {
    const id = r.id;
    if (r.claim_state === 'CLAIMED') {
      if (r.status !== 'in_progress' || r.finished_at) danglingClaimed.push({ id, status: r.status, finished_at: r.finished_at ?? null });
      const a = r.checkout_run_id;
      const b = r.execution_run_id;
      if (!a || !b || a !== b) brokenLocks.push({ id, checkout_run_id: a ?? null, execution_run_id: b ?? null });
    } else if (r.checkout_run_id || r.execution_run_id) {
      brokenLocks.push({ id, claim_state: r.claim_state, checkout_run_id: r.checkout_run_id, execution_run_id: r.execution_run_id });
    }
    const isTerminalClaim = terminal.has(r.claim_state);
    if (isTerminalClaim !== (r.status === 'done')) {
      terminalMismatch.push({ id, claim_state: r.claim_state, status: r.status });
    }
  }
  return {
    ok: danglingClaimed.length === 0 && brokenLocks.length === 0 && terminalMismatch.length === 0,
    checked: rows.length,
    danglingClaimed,
    brokenLocks,
    terminalMismatch
  };
}

/** 单任务审计快捷入口（读库版，供脚本/巡检用；纯函数版见 auditClaims）。 */
export async function auditClaimsDb(db, sqlText = 'SELECT * FROM router_tickets') {
  const { rows } = await db.query(sqlText);
  return auditClaims(rows.map(rowToTask));
}

export function newRunId(prefix = 'run') {
  return `${prefix}-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
}
