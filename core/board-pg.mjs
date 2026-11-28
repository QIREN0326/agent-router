// PG 版任务板（Phase2）：与 core/board.mjs 同形状的 API，底层走 PostgreSQL。
// 本阶段只新增，不切换：router.mjs / core/board.mjs 均未改动。
// 连接串从 env 取（ROUTER_PG_URL / DATABASE_URL），禁止硬编码口令；驱动 pg 未安装时可注入 client。
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { claimStateOf, normalizeClaimState, displayStatus } from './claims.mjs';
// Sprint 8: PG 目标单源（与 watchdog /health 同优先级同词汇），本模块 re-export 供调用方对账。
export { resolvePgTarget, resolvePgTargetFromEnv, parsePgUrl, DEFAULT_PG_HOST, DEFAULT_PG_PORT } from '../lib/pg-target.mjs';

const nowIso = value => (value instanceof Date ? value.toISOString() : value);

/** 版本冲突：CAS 未命中（UPDATE ... WHERE version=$n 返回 0 行） */
export class CasConflictError extends Error {
  constructor(id, expected) {
    super(`版本冲突：任务 ${id} 的 version 已不是 ${expected}（CAS 失败，请重新读取后再改）`);
    this.name = 'CasConflictError';
    this.taskId = id;
    this.expectedVersion = expected;
  }
}

const toId = id => {
  const s = String(id);
  const n = Number(s.startsWith('T') ? s.slice(1) : s);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const rowToTask = row => row && ({
  id: `T${row.id}`,
  title: row.title,
  spec: row.spec,
  assignee: row.assignee,
  blocked_by: row.blocked_by || [],
  isolated: !!row.isolated,
  status: row.status,
  result: row.result,
  artifacts: row.artifacts || [],
  created_by: row.created_by,
  created_at: nowIso(row.created_at),
  updated_at: nowIso(row.updated_at),
  updated_by: row.updated_by,
  version: row.version,
  lease_owner: row.lease_owner,
  lease_expires_at: nowIso(row.lease_expires_at),
  idempotency_key: row.idempotency_key,
  // S0 并表：claims 五态与双锁列在同一张表；无列时按 status 推导（旧库兼容）
  claim_state: row.claim_state ? normalizeClaimState({ claim_state: row.claim_state, status: row.status }) : claimStateOf(row.status),
  checkout_run_id: row.checkout_run_id || null,
  execution_run_id: row.execution_run_id || null,
  display_status: displayStatus({ claim_state: row.claim_state, status: row.status })
});

const rowToMessage = row => row && ({
  id: `M${row.id}`,
  from: row.from_agent,
  to: row.to_agent,
  task_id: row.ticket_id ? `T${row.ticket_id}` : null,
  severity: row.severity,
  content: row.content,
  read: row.read,
  ts: nowIso(row.created_at)
});

/** 懒加载默认驱动；连接串只从 env 读，绝不内置口令 */
export async function createPgClient(connectionString = process.env.ROUTER_PG_URL || process.env.DATABASE_URL) {
  // Sprint 3 PG 默认行为（显式、可覆盖）：无连接串一律抛错，绝不静默连任何默认
  // 端口。调用方二选一：(1) 设 ROUTER_PG_URL / DATABASE_URL；(2) 显式注入 client；
  // (3) exe/面板场景走零值只读桩（bin/router-exe.mjs makeClient，非本函数）。
  // 覆盖记录见 docs/prod-version-pg.md。
  if (!connectionString) throw new Error('缺少 PG 连接串：请设置 ROUTER_PG_URL 或 DATABASE_URL（无默认值，不连 5432/5434；只读零桩场景请走 exe 的 pg_url 为空分支）');
  let pg;
  try {
    pg = await import('pg');
  } catch {
    throw new Error('pg 驱动未安装（本阶段禁 npm install）：请注入 client，或后续阶段安装 pg 后再用默认连接');
  }
  const Client = pg.default?.Client || pg.Client;
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

export class BoardPg extends EventEmitter {
  constructor({ client = null, connectionString = null } = {}) {
    super();
    this.client = client;
    this.connectionString = connectionString;
  }

  async #db() {
    if (!this.client) this.client = await createPgClient(this.connectionString || undefined);
    return this.client;
  }

  /** 取单个任务（同 board.task） */
  async task(id) {
    const n = toId(id);
    if (!n) return null;
    const db = await this.#db();
    const { rows } = await db.query('SELECT * FROM router_tickets WHERE id=$1', [n]);
    return rowToTask(rows[0]);
  }

  /**
   * 创建任务（同 board.createTask）。
   * 幂等键：opts.idempotency_key；缺省用随机 UUID（此时不去重）。
   * 重复键 → 返回既有任务并带 deduped: true（ON CONFLICT DO NOTHING）。
   */
  async createTask({ title, spec = '', assignee, blocked_by = [], isolated = false, idempotency_key = null, result = null, artifacts = [] }, by) {
    const db = await this.#db();
    const key = idempotency_key || crypto.randomUUID();
    const { rows: seqRows } = await db.query("SELECT nextval('router_tickets_id_seq') AS n");
    const n = Number(seqRows[0].n);
    const sql = `INSERT INTO router_tickets
      (id, idempotency_key, task_id, title, spec, assignee, status, version, blocked_by, isolated, result, artifacts, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,'pending',0,$7::jsonb,$8,$9,$10::jsonb,$11)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *`;
    const { rows } = await db.query(sql, [n, key, `T${n}`, title, spec, assignee, JSON.stringify(blocked_by), !!isolated, result, JSON.stringify(artifacts), by]);
    if (rows[0]) {
      const task = rowToTask(rows[0]);
      this.emit('task:created', task);
      return task;
    }
    const existing = await db.query('SELECT * FROM router_tickets WHERE idempotency_key=$1', [key]);
    const task = rowToTask(existing.rows[0]);
    if (!task) throw new Error(`幂等键冲突但未找到既有任务: ${key}`);
    return { ...task, deduped: true };
  }

  /**
   * 更新任务（同 board.updateTask）+ CAS。
   * 若 patch.expected_version 给出则用之，否则用当前读到的 version；
   * UPDATE ... WHERE id=$ AND version=$ 返回 0 行 → 抛 CasConflictError。
   */
  async updateTask(id, patch = {}, by = 'router') {
    const n = toId(id);
    if (!n) return null;
    const db = await this.#db();
    const { rows: curRows } = await db.query('SELECT * FROM router_tickets WHERE id=$1', [n]);
    const cur = curRows[0];
    if (!cur) return null;

    const expected = patch.expected_version != null ? Number(patch.expected_version) : Number(cur.version);
    const prev = cur.status;
    const next = {
      title: patch.title ?? cur.title,
      spec: patch.spec ?? cur.spec,
      assignee: patch.assignee ?? cur.assignee,
      status: patch.status ?? cur.status,
      result: patch.result !== undefined ? patch.result : cur.result,
      blocked_by: patch.blocked_by !== undefined ? patch.blocked_by : cur.blocked_by,
      isolated: patch.isolated !== undefined ? !!patch.isolated : !!cur.isolated,
      artifacts: patch.artifacts !== undefined ? patch.artifacts : cur.artifacts,
      lease_owner: patch.lease_owner !== undefined ? patch.lease_owner : cur.lease_owner,
      lease_expires_at: patch.lease_expires_at !== undefined ? patch.lease_expires_at : cur.lease_expires_at
    };
    const sql = `UPDATE router_tickets SET
        title=$3, spec=$4, assignee=$5, status=$6, result=$7,
        blocked_by=$8::jsonb, isolated=$9, artifacts=$10::jsonb,
        lease_owner=$11, lease_expires_at=$12,
        claim_state=CASE WHEN $6='done' THEN 'COMPLETED'
                         WHEN $6='in_progress' THEN 'CLAIMED'
                         WHEN $6='pending' THEN 'UNCLAIMED'
                         WHEN $6='stalled' THEN 'STEALABLE'
                         ELSE claim_state END,
        checkout_run_id=CASE WHEN $6='in_progress' THEN COALESCE(checkout_run_id, lease_owner) ELSE checkout_run_id END,
        version=version+1, updated_at=now(), updated_by=$13,
        started_at=COALESCE(started_at, CASE WHEN $6='in_progress' THEN now() ELSE NULL END),
        finished_at=CASE WHEN $6 IN ('done','failed') AND status<>$6 THEN now() ELSE finished_at END
      WHERE id=$1 AND version=$2
      RETURNING *`;
    const { rows } = await db.query(sql, [n, expected, next.title, next.spec, next.assignee, next.status, next.result,
      JSON.stringify(next.blocked_by || []), next.isolated, JSON.stringify(next.artifacts || []), next.lease_owner,
      next.lease_expires_at, by]);
    if (!rows[0]) throw new CasConflictError(`T${n}`, expected);
    const task = rowToTask(rows[0]);
    this.emit('task:updated', task, prev);
    return task;
  }

  /** 认领下一个 pending（FOR UPDATE SKIP LOCKED）；租约到期可被重新认领 */
  async claimNext(owner, leaseSeconds = 300) {
    const db = await this.#db();
    const sql = `UPDATE router_tickets SET
        status='in_progress', claim_state='CLAIMED', checkout_run_id=$1,
        lease_owner=$1,
        lease_expires_at=now() + ($2::int * interval '1 second'),
        version=version+1, updated_at=now(), updated_by=$1
      WHERE id = (
        SELECT id FROM router_tickets
        WHERE status='pending' AND (lease_expires_at IS NULL OR lease_expires_at < now())
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) RETURNING *`;
    const { rows } = await db.query(sql, [owner, Number(leaseSeconds)]);
    return rowToTask(rows[0]);
  }

  /** 事件 append-only；ack 语义：INSERT 成功才返回 acked:true */
  async appendEvent(ticketId, eventType, actor = null, payload = {}) {
    const db = await this.#db();
    const n = ticketId == null ? null : toId(ticketId);
    try {
      const { rows } = await db.query(
        'INSERT INTO router_task_events (ticket_id, event_type, actor, payload) VALUES ($1,$2,$3,$4::jsonb) RETURNING seq, created_at',
        [n, eventType, actor, JSON.stringify(payload)]
      );
      return { acked: true, seq: Number(rows[0].seq), created_at: nowIso(rows[0].created_at) };
    } catch (error) {
      return { acked: false, error: error?.message || String(error) };
    }
  }

  /** 发消息（同 board.sendMessage）；severity = major | minor */
  async sendMessage({ from, to, content, task_id = null, severity = 'minor' }) {
    if (!['major', 'minor'].includes(severity)) throw new Error(`severity 必须是 major 或 minor（收到 ${severity}）`);
    const db = await this.#db();
    const n = task_id == null ? null : toId(task_id);
    const { rows } = await db.query(
      `INSERT INTO router_messages (ticket_id, from_agent, to_agent, severity, content)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [n, from, to, severity, content]
    );
    const msg = rowToMessage(rows[0]);
    this.emit('message', msg);
    return msg;
  }

  /** 收件箱（同 board.inbox）；广播 to='*' 只读不代他人标记已读 */
  async inbox(name, { unreadOnly = false, markRead = true } = {}) {
    const db = await this.#db();
    const where = unreadOnly
      ? "WHERE (to_agent=$1 OR to_agent='*') AND from_agent<>$1 AND read=false"
      : "WHERE (to_agent=$1 OR to_agent='*') AND from_agent<>$1";
    const { rows } = await db.query(`SELECT * FROM router_messages ${where} ORDER BY id`, [name]);
    const mine = rows.map(rowToMessage);
    if (markRead) {
      const ids = rows.filter(r => r.to_agent === name && !r.read).map(r => r.id);
      if (ids.length) await db.query('UPDATE router_messages SET read=true WHERE id = ANY($1::bigint[])', [ids]);
      for (const m of mine) if (m.to === name) m.read = true;
    }
    return mine;
  }

  /** 结束（同 board.finish）：落 append-only 事件，不建额外表 */
  async finish(summary, by) {
    const at = new Date().toISOString();
    const ack = await this.appendEvent(null, 'finished', by, { summary, at });
    if (!ack.acked) throw new Error(`finish 事件写库失败: ${ack.error}`);
    const finished = { summary, at, by };
    this.emit('finished', finished);
    return finished;
  }
}
