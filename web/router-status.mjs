// Phase5 · Router 只读状态页：GET / 返回
// { tickets_open, events_24h, spans_24h, guards_triggered }
// 仅本机 127.0.0.1；端口 env ROUTER_STATUS_PORT（默认 3931）；无任何写接口。
// n8n 侧本单不建工作流——这里只备好被调端。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createPgClient } from '../core/board-pg.mjs';
import { loadConfig, route, dispatchByRoute, DEFAULT_STATE_DIR } from '../core/magpie-route.mjs';
import { renderOps, renderDelivery, renderPortal, renderSettings } from './router-pages.mjs';
import { SettingsStore } from '../core/settings-store.mjs';
import { errorPayload } from '../core/humanize.mjs';
// L13 接线：R2 认领审计（只读）+ S1 注册表 v2 快照，挂到 /api/ops 只读面。
import { auditClaims } from '../core/concurrency.mjs';
import { registrySnapshot } from '../core/provider-registry-v2.mjs';

export const DEFAULT_PORT = 3931;
export const DEFAULT_SPAN_PATH = 'D:/HermesData/cache/lv3_work/router_spans.jsonl';

const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const providersPath = () => process.env.ROUTER_AGENT_PROVIDERS
  || path.join(HERE_DIR, '..', 'core', 'agent-providers.json');
export const stateDir = () => process.env.ROUTER_STATE_DIR || DEFAULT_STATE_DIR;
const routerConfigPath = () => process.env.ROUTER_CONFIG_PATH
  || path.join(os.homedir(), '.config', 'router', 'router-config.json');

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

const spanFile = p => p || process.env.ROUTER_SPAN_PATH || DEFAULT_SPAN_PATH;

/** spans_24h：span 行无时间字段，按文件 24h 内是否更新近似（全量计数） */
export function spans24h(file = spanFile()) {
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs > 24 * 60 * 60 * 1000) return 0;
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length;
  } catch { return 0; }
}

/** 只读聚合：PG 三数 + span 文件计数 */
export async function collectStatus({ client = null, spanPath = null } = {}) {  const own = !client;
  const db = client || await createPgClient();
  try {
    const { rows } = await db.query(`SELECT
      (SELECT count(*) FROM router_tickets WHERE status IN ('pending','in_progress')) AS tickets_open,
      (SELECT count(*) FROM router_task_events WHERE created_at > now() - interval '24 hours') AS events_24h,
      (SELECT count(*) FROM router_task_events WHERE event_type='guard:blocked' AND created_at > now() - interval '24 hours') AS guards_triggered`);
    const r = rows[0] || {};
    return {
      tickets_open: Number(r.tickets_open || 0),
      events_24h: Number(r.events_24h || 0),
      spans_24h: spans24h(spanFile(spanPath)),
      guards_triggered: Number(r.guards_triggered || 0)
    };
  } finally {
    if (own && db && typeof db.end === 'function') { try { await db.end(); } catch {} }
  }
}

/** 只读：open tickets + 最近事件 + 守卫/熔断状态 */
export async function collectOps({ client = null } = {}) {
  const own = !client;
  const db = client || await createPgClient();
  try {
    const [tickets, events, guards, halts] = await Promise.all([
      db.query("SELECT id,title,assignee,status FROM router_tickets WHERE status IN ('pending','in_progress') ORDER BY id LIMIT 50"),
      db.query('SELECT seq,event_type,actor,created_at FROM router_task_events ORDER BY seq DESC LIMIT 50'),
      db.query("SELECT count(*) AS n FROM router_task_events WHERE event_type='guard:blocked' AND created_at > now() - interval '24 hours'"),
      db.query("SELECT count(*) AS n FROM router_task_events WHERE event_type='guard:blocked' AND payload->>'guard'='halt' AND created_at > now() - interval '1 hour'")
    ]);
    // L13：认领三查（悬空 CLAIMED / 双锁不一致 / 终态错配）——只读投影，查询失败不影响运营台
    let claims = null;
    try {
      const { rows: claimRows } = await db.query(
        'SELECT id,status,claim_state,checkout_run_id,execution_run_id,finished_at FROM router_tickets ORDER BY id LIMIT 500');
      claims = auditClaims(claimRows.map(r => ({ ...r, id: `T${r.id}` })));
    } catch { claims = null; }
    return {
      tickets: tickets.rows,
      events: events.rows,
      guards_triggered: Number(guards.rows[0]?.n || 0),
      halted: Number(halts.rows[0]?.n || 0) > 0,
      claims,
      registry: registrySnapshot()
    };
  } finally {
    if (own && db && typeof db.end === 'function') { try { await db.end(); } catch {} }
  }
}

function readSpanLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/** 只读：span 列表（交付台） */
export function collectDelivery({ spanPath = null } = {}) {
  return {
    spans: readSpanLines(spanFile(spanPath)).slice(-100).map(s => ({
      span_id: s.span_id, ticket: s.ticket, agent: s.agent, parent: s.parent,
      verdict: s.verdict, ms: s.ms, ok: s.ok, depth: s.depth, summary: s.summary
    }))
  };
}

/** 只读：单 ticket 时间线（events + spans） */
export async function collectTicket(id, { client = null, spanPath = null } = {}) {
  const num = Number(String(id || '').replace(/^T/i, ''));
  if (!Number.isInteger(num) || num <= 0) throw new Error(`ticket id 非法: ${id}`);
  const own = !client;
  const db = client || await createPgClient();
  try {
    const { rows } = await db.query('SELECT seq,event_type,actor,created_at FROM router_task_events WHERE ticket_id=$1 ORDER BY seq', [num]);
    const spans = readSpanLines(spanFile(spanPath)).filter(s => Number(s.ticket) === num || String(s.ticket) === `T${num}`);
    return { ticket: `T${num}`, events: rows, spans };
  } finally {
    if (own && db && typeof db.end === 'function') { try { await db.end(); } catch {} }
  }
}

export function createStatusServer({ client = null, spanPath = null, port = null, logger = console, settings = null } = {}) {
  const listenPort = port != null ? Number(port) : Number(process.env.ROUTER_STATUS_PORT || DEFAULT_PORT);
  const lastRoutes = [];   // MAG-2：内存环，最近 20 条 route 决策（volatile，重启清空）
  const settingsStore = settings || new SettingsStore({
    client: client?.isStub ? null : client,
    seats: (() => { try { const doc = loadConfig(providersPath()); return Array.isArray(doc.seats) ? doc.seats : Object.keys(doc.seats || {}); } catch { return []; } })()
  });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (!chunks.length) return {};
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
    };

    // 唯一写端点：POST /api/reload（仅重载配置，不执行派发）+ POST /api/dispatch（真派发闭环）
    if (req.method === 'POST') {
      if (u.pathname === '/api/settings') {
        const body = await readBody();
        try {
          const out = await settingsStore.write(body, { by: String(req.headers['x-actor'] || 'panel').slice(0, 80) });
          sendJson(200, out);
        } catch (e) {
          sendJson(400, errorPayload(e, { where: 'POST /api/settings' }));
        }
        return;
      }
      if (u.pathname === '/api/dispatch') {
        const body = await readBody();
        const mode = String(body.mode || 'probe');
        const probeFile = 'D:/HermesData/cache/lv3_work/mag4_e2e_probe.txt';
        const prompt = body.prompt || ('把一行 PONG-MAG4 追加写入 ' + probeFile + '；只写这一行，不要其它输出。');
        try {
          const res = await dispatchByRoute(body.intent || '', prompt, {
            session: body.session || null,
            caller: body.caller || 'default',
            mode,
            dir: stateDir(),
            configPath: providersPath(),
            excludeAgents: ['kilo']
          });
          // 派发决策同样进入 last_routes 环（ops 页「路由动态」可见）
          lastRoutes.push({
            at: new Date().toISOString(),
            intent: String(body.intent || '').slice(0, 200),
            caller: body.caller || 'default',
            group: res.group || null,
            order: res.order || [],
            affinity_hit: !!res.affinity_hit
          });
          if (lastRoutes.length > 20) lastRoutes.shift();
          sendJson(200, res);
        } catch (e) {
          sendJson(503, { dispatched: false, error: e?.message || String(e) });
        }
        return;
      }
      if (u.pathname === '/api/reload') {
        try {
          const doc = loadConfig(providersPath());
          const cfg = readJsonFile(routerConfigPath(), null);
          if (cfg === null) throw new Error('router-config.json 不可解析: ' + routerConfigPath());
          sendJson(200, { reloaded: true, groups: Object.keys(doc.groups).length, at: new Date().toISOString() });
        } catch (e) {
          sendJson(503, { reloaded: false, error: e?.message || String(e) });
        }
        return;
      }
      // 既有只读面保持 405（页面/状态/旧数据接口）；其余未知路径 404（MAG-2 口径）
      const legacyRead = u.pathname === '/' || u.pathname === '/router-ops'
        || u.pathname === '/router-delivery' || u.pathname === '/router-portal' || u.pathname === '/settings'
        || u.pathname === '/api/ops' || u.pathname === '/api/delivery' || u.pathname === '/api/ticket';
      if (legacyRead) {
        sendJson(405, { error: 'read-only endpoint: only GET is allowed' });
      } else {
        sendJson(404, { error: 'not found' });
      }
      return;
    }
    if (req.method !== 'GET') {
      sendJson(405, { error: 'read-only endpoint: only GET is allowed (POST /api/reload excepted)' });
      return;
    }

    const pagesOn = String(process.env.ROUTER_PAGES || 'on').toLowerCase() !== 'off';
    // ops 页只读数据：groups 名单（providers.json）+ served（席位上次被用）+ affinity（会话粘性）+ 内存 last_routes 环
    let opsData = { groups: {}, lastRoutes: [], affinity: {} };
    try {
      const doc = loadConfig(providersPath());
      const served = readJsonFile(path.join(stateDir(), 'served.json'), {});
      const aff = readJsonFile(path.join(stateDir(), 'affinity.json'), {});
      const groups = {};
      for (const [name, g] of Object.entries(doc.groups)) {
        const sv = {};
        for (const m of g.members) sv[m] = served[m] || null;
        groups[name] = { routing: g.routing, members: g.members, served: sv };
      }
      opsData = { groups, lastRoutes: lastRoutes.slice(), affinity: aff };
    } catch { opsData = { groups: {}, lastRoutes: lastRoutes.slice(), affinity: {} }; }
    const pages = {
      '/router-ops': () => renderOps(opsData),
      '/router-delivery': renderDelivery,
      '/router-portal': renderPortal,
      '/settings': renderSettings
    };

    // R5：常驻活验探针（不查库，永远 200；用于 /health 探活）
    if (u.pathname === '/health') {
      sendJson(200, {
        ok: true, service: 'router', at: new Date().toISOString(), pid: process.pid,
        backend: client?.isStub ? 'zero-stub' : (client ? 'pg' : 'zero-stub'), pages: pagesOn
      });
      return;
    }

    // MAG-2：只读路由预览（排顺序，不派发；affinity 粘由 magpie-route 处理）
    if (u.pathname === '/api/route') {
      const intent = u.searchParams.get('intent') || '';
      const caller = u.searchParams.get('caller') || 'default';
      const session = u.searchParams.get('session') || null;
      try {
        const r = route(intent, { session, caller, dir: stateDir(), configPath: providersPath() });
        lastRoutes.push({
          at: new Date().toISOString(), intent: intent.slice(0, 200), caller,
          group: r.group, order: r.member_order, affinity_hit: !!r.affinity
        });
        if (lastRoutes.length > 20) lastRoutes.shift();
        sendJson(200, { group: r.group, order: r.member_order, affinity_hit: !!r.affinity });
      } catch (e) {
        sendJson(503, { error: e?.message || String(e) });
      }
      return;
    }

    // MAG-2：groups 名单 + 各成员 served 时间戳（读 served.json）
    if (u.pathname === '/api/groups') {
      try {
        const doc = loadConfig(providersPath());
        const served = readJsonFile(path.join(stateDir(), 'served.json'), {});
        const groups = {};
        for (const [name, g] of Object.entries(doc.groups)) {
          const sv = {};
          for (const m of g.members) sv[m] = served[m] || null;
          groups[name] = { routing: g.routing, members: g.members, served: sv };
        }
        sendJson(200, { seats: doc.seats, groups });
      } catch (e) {
        sendJson(503, { error: e?.message || String(e) });
      }
      return;
    }

    if (pages[u.pathname]) {
      if (!pagesOn) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'pages disabled: ROUTER_PAGES=off' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(pages[u.pathname]());
      return;
    }
    const json = async fn => {
      try {
        const data = await fn();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
      } catch (e) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e?.message || String(e), spans_24h: spans24h(spanFile(spanPath)) }));
      }
    };
    if (u.pathname === '/api/ops') return json(() => collectOps({ client }));
    if (u.pathname === '/api/settings') return json(() => settingsStore.read());
    if (u.pathname === '/api/delivery') return json(() => collectDelivery({ spanPath }));
    if (u.pathname === '/api/ticket') return json(() => collectTicket(u.searchParams.get('id'), { client, spanPath }));
    if (u.pathname !== '/') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    // 内容协商：浏览器（Accept 含 text/html）→ 302 人类面板；curl/默认（*/* 或 json）→ 原 JSON 不变
    const accept = String(req.headers['accept'] || '');
    if (accept.includes('text/html')) {
      res.writeHead(302, { location: '/router-ops', 'content-type': 'text/plain; charset=utf-8' });
      res.end('302 → /router-ops');
      return;
    }
    return json(async () => ({
      ...(await collectStatus({ client, spanPath })),
      routing: { last_routes: lastRoutes.slice(), volatile: true }
    }));
  });
  server.listenPort = listenPort;
  server.lastRoutes = lastRoutes;
  return server;
}
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const srv = createStatusServer();
  srv.listen(srv.listenPort, '127.0.0.1', () => {
    console.log(`router-status (read-only) on http://127.0.0.1:${srv.listenPort}/`);
  });
}
