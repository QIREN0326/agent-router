// R-01 · 后端切换门：ROUTER_BACKEND=pg（默认）/ memory（逃生门，永久保留）
// pg：新 ticket / 事件 / guard / Span 写 PG（board-pg + scheduler-pg 全链）；
//     调度器自身仍用内存 Board 作运行时视图（上游同步 API），不迁移旧内存态、不做静默回落。
// memory：与切换前行为一致（纯内存）。
import { Board } from './board.mjs';
import { BoardPg, createPgClient } from './board-pg.mjs';

export class BackendUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackendUnavailableError';
  }
}

/** 读取后端模式；缺省 pg，未知值显式报错（不静默） */
export function backendMode(env = process.env) {
  const raw = String(env.ROUTER_BACKEND ?? '').trim().toLowerCase();
  if (!raw) return 'pg';
  if (raw === 'pg' || raw === 'memory') return raw;
  throw new Error(`ROUTER_BACKEND 只能是 pg 或 memory（收到 "${raw}"）`);
}

/**
 * 打开并校验 PG 后端：连接 + router_* 三表必须存在。
 * 任何失败 → BackendUnavailableError（调用方必须退出，禁回落内存）。
 */
export async function openPgBackend({ client = null, connect = null } = {}) {
  let db = client;
  try {
    if (!db) db = connect ? await connect() : await createPgClient();
  } catch (e) {
    throw new BackendUnavailableError(
      `PG 后端不可用：${e?.message || e}。ROUTER_BACKEND=pg（默认）；禁止静默回落内存。` +
      `如确需内存模式，请显式设置 ROUTER_BACKEND=memory。`
    );
  }
  try {
    const { rows } = await db.query(
      "SELECT to_regclass('public.router_tickets') AS t, to_regclass('public.router_task_events') AS e, to_regclass('public.router_messages') AS m"
    );
    const r = rows?.[0] || {};
    if (!r.t || !r.e || !r.m) {
      throw new Error(`router_* 三表缺失（t=${r.t} e=${r.e} m=${r.m}）；请先执行 Phase2 DDL`);
    }
  } catch (e) {
    try { if (db && typeof db.end === 'function') await db.end(); } catch {}
    throw new BackendUnavailableError(
      `PG 后端不可用：${e?.message || e}。ROUTER_BACKEND=pg（默认）；禁止静默回落内存。` +
      `如确需内存模式，请显式设置 ROUTER_BACKEND=memory。`
    );
  }
  return new BoardPg({ client: db });
}

/**
 * 统一入口（router 启动 / 单测复用）：
 * 返回 { mode, board, pg }；board 始终是内存 Board（调度器同步视图），pg 仅 pg 模式非空。
 */
export async function openBackend({ mode = backendMode(), boardFile = null, client = null, connect = null } = {}) {
  if (mode === 'memory') return { mode: 'memory', board: new Board(boardFile), pg: null };
  const pg = await openPgBackend({ client, connect });
  return { mode: 'pg', board: new Board(boardFile), pg };
}
