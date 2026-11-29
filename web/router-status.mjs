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
import { versionSnapshot } from '../lib/version.mjs';
import { resolvePgTarget } from '../lib/pg-target.mjs';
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
const PUBLIC_DIR = path.join(HERE_DIR, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8' };
// 协作大盘静态面：与 web/server.mjs 同一批文件，显式白名单，不经目录遍历
const BOARD_ASSETS = new Map([
  ['/router-board', [PUBLIC_DIR, 'router-board.html']],
  ['/router-board.css', [PUBLIC_DIR, 'router-board.css']],
  ['/router-board-page.mjs', [PUBLIC_DIR, 'router-board-page.mjs']],
  ['/router-board.mjs', [HERE_DIR, 'router-board.mjs']]
]);
// 协作拓扑（只读壳的次级入口）：大盘左轨"拓扑"新开窗口时要有真页面可落，
// 否则 /flow 在只读 serve 上是 404。页面实现不动（仍是 web/public/flow.*），
// 这里只补路由与静态资源。flow.js 只读 /api/runs*，SSE 缺失时页面自身降级。
const FLOW_ASSETS = new Map([
  ['/flow', [PUBLIC_DIR, 'flow.html']],
  ['/flow.css', [PUBLIC_DIR, 'flow.css']],
  ['/flow.js', [PUBLIC_DIR, 'flow.js']]
]);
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

function serveBoardFile(res, root, name) {
  const full = path.resolve(root, name);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  fs.createReadStream(full).pipe(res);
}

// 大盘只能读运行快照：同一个 safeId 规则 + 只读磁盘投影，不实例化 Runs（exe 内不能写/起进程）
const safeRunId = id => typeof id === 'string' && /^[a-zA-Z0-9_-][\w.-]{0,180}$/.test(id) && id !== '..';
function resolveBoardDataDir(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.AGENT_ROUTER_DATA_DIR) return path.resolve(process.env.AGENT_ROUTER_DATA_DIR);
  const repoData = path.join(HERE_DIR, '..', 'data');
  if (fs.existsSync(repoData)) return repoData;
  // SEA 资产解到临时目录，真实运行目录在 exe 同级的仓库里
  return path.join(path.dirname(process.execPath), '..', 'data');
}
function boardRuns(dataDir) {
  let entries;
  try { entries = fs.readdirSync(dataDir, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory() && safeRunId(e.name)).flatMap(e => {
    const dir = path.join(dataDir, e.name);
    const board = readJsonFile(path.join(dir, 'board.json'), null);
    if (!board || typeof board !== 'object') return [];
    const meta = readJsonFile(path.join(dir, 'run.json'), {});
    const tasks = Array.isArray(board.tasks) ? board.tasks : [];
    const n = status => tasks.filter(t => t.status === status).length;
    return [{
      id: e.name, goal: meta.goal || '', mode: meta.mode || 'goal', settings: meta.settings || null,
      mtime: Number(meta.startedAt) || fs.statSync(dir).mtimeMs, live: false,
      status: meta.status === 'running' ? 'interrupted' : (meta.status || 'finished'),
      summary: { total: tasks.length, done: n('done'), failed: n('failed'), running: n('in_progress') }
    }];
  }).sort((a, b) => b.mtime - a.mtime);
}
function boardRunDetail(dataDir, id) {
  if (!safeRunId(id)) throw new Error('无效运行标识');
  const dir = path.join(dataDir, id);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('运行不存在');
  const meta = readJsonFile(path.join(dir, 'run.json'), {});
  const board = readJsonFile(path.join(dir, 'board.json'), null);
  if (!board || typeof board !== 'object') throw new Error('运行不存在');
  return {
    id, goal: meta.goal || '', mode: meta.mode || 'goal', settings: meta.settings || null,
    status: meta.status === 'running' ? 'interrupted' : (meta.status || 'finished'),
    exitCode: meta.exitCode ?? null,
    startedAt: Number(meta.startedAt) || fs.statSync(dir).mtimeMs,
    board
  };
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
    // L31b（A 案）：ticket 行追加 claim_state / 双锁 runId / 起止时间，供统一调度页投影进度条（纯追加，旧键不变）
    const [tickets, events, guards, halts] = await Promise.all([
      db.query("SELECT id,title,assignee,status,claim_state,checkout_run_id,execution_run_id,started_at,finished_at FROM router_tickets WHERE status IN ('pending','in_progress') ORDER BY id LIMIT 50"),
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

// Sprint 3 版本单源：调用方可显式传入 buildHead/buildHeadSource/builtAt
//（exe 侧已按 env > VERSION 解析好）；不传则本模块按同一优先级自解析，
//保证 /health 与 `version` 命令永远同源。
export function createStatusServer({ client = null, spanPath = null, port = null, logger = console, settings = null, reconnect = null, degradedReason = null, strictPg = false, buildHead = null, buildHeadSource = null, builtAt = null, pgUrl = null, pgTarget = null, dataDir = null } = {}) {
  const listenPort = port != null ? Number(port) : Number(process.env.ROUTER_STATUS_PORT || DEFAULT_PORT);
  const boardDataDir = resolveBoardDataDir(dataDir);
  const lastRoutes = [];   // MAG-2：内存环，最近 20 条 route 决策（volatile，重启清空）
  // L23：PG client 放 holder，reload 重建时整体替换 —— 下面既有闭包引用自动指向新连接
  const pgHolder = { client };
  const getClient = () => pgHolder.client;
  // Sprint 3：版本快照单源 —— 显式传入优先，否则按 env > VERSION 文件自解析。
  const _snap = (buildHead && buildHeadSource)
    ? { head: buildHead, head_source: buildHeadSource, built_at: builtAt || 'unknown' }
    : versionSnapshot();
  const versionInfo = { head: _snap.head, head_source: _snap.head_source, built_at: _snap.built_at };
  // L27：启动期降级原因。pg 后端正常 => null；零桩 => 短原因串（reload 重建成功后置 null）。
  let bootDegradeReason = client?.isStub ? (degradedReason || 'degraded') : null;
  const ownsSettings = !settings;
  const settingsStore = settings || new SettingsStore({
    client: getClient()?.isStub ? null : getClient(),
    seats: (() => { try { const doc = loadConfig(providersPath()); return Array.isArray(doc.seats) ? doc.seats : Object.keys(doc.seats || {}); } catch { return []; } })()
  });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const parts = u.pathname.split('/').filter(Boolean).flatMap(p => { try { return [decodeURIComponent(p)]; } catch { return [p]; } });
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
          // L23：reload 真重建 PG client（切后端）—— 先建新，成功后才关旧；失败保持旧连接并 500 说明原因
          let switched = null;
          if (typeof reconnect === 'function') {
            let next;
            try {
              next = await reconnect(cfg);
            } catch (e) {
              sendJson(500, {
                reloaded: false,
                previous_kept: true,
                backend: getClient()?.isStub ? 'zero-stub' : (getClient() ? 'pg' : 'zero-stub'),
                error: 'PG 重建失败，已保持旧连接：' + (e?.message || String(e))
              });
              return;
            }
            const old = getClient();
            pgHolder.client = next;
            if (ownsSettings) {
              settingsStore.client = next?.isStub ? null : (next || null);
              settingsStore.schemaReady = false;
              settingsStore.degradedReason = null;
              settingsStore.backend = settingsStore.client ? 'pg' : 'memory';
            }
            switched = {
              from: old?.isStub ? 'zero-stub' : (old ? 'pg' : 'none'),
              to: next?.isStub ? 'zero-stub' : (next ? 'pg' : 'none'),
              old_closed: false
            };
            // L27：重建成功且拿到真后端 => 降级原因清除；仍是零桩则保留/更新原因
            bootDegradeReason = next?.isStub ? (bootDegradeReason || 'degraded') : null;
            if (old && old !== next && typeof old.end === 'function') {
              try { await old.end(); switched.old_closed = true; } catch (e) { switched.old_close_error = e?.message || String(e); }
            }
          }
          sendJson(200, {
            reloaded: true,
            groups: Object.keys(doc.groups).length,
            at: new Date().toISOString(),
            backend: getClient()?.isStub ? 'zero-stub' : (getClient() ? 'pg' : 'zero-stub'),
            client_rebuilt: !!switched,
            ...(switched ? { switch: switched } : {})
          });
        } catch (e) {
          sendJson(503, { reloaded: false, error: e?.message || String(e) });
        }
        return;
      }
      // 既有只读面保持 405（页面/状态/旧数据接口）；其余未知路径 404（MAG-2 口径）
      const legacyRead = u.pathname === '/' || u.pathname === '/router-ops'
        || u.pathname === '/router-delivery' || u.pathname === '/router-portal' || u.pathname === '/settings'
        || u.pathname === '/api/ops' || u.pathname === '/api/delivery' || u.pathname === '/api/ticket'
        || BOARD_ASSETS.has(u.pathname) || FLOW_ASSETS.has(u.pathname) || u.pathname === '/api/runs'
        || (parts[0] === 'api' && parts[1] === 'runs' && parts.length === 3);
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

    // Sprint10：协作大盘——与 createApp 同一批静态资产，exe 走本服务也能打开
    if (BOARD_ASSETS.has(u.pathname)) {
      if (!pagesOn) { sendJson(404, { error: 'pages disabled: ROUTER_PAGES=off' }); return; }
      const [root, name] = BOARD_ASSETS.get(u.pathname);
      return serveBoardFile(res, root, name);
    }
    // 协作拓扑（只读壳次级入口）：大盘左轨"拓扑"新开窗口落这里
    if (FLOW_ASSETS.has(u.pathname)) {
      if (!pagesOn) { sendJson(404, { error: 'pages disabled: ROUTER_PAGES=off' }); return; }
      const [root, name] = FLOW_ASSETS.get(u.pathname);
      return serveBoardFile(res, root, name);
    }

    // R5：常驻活验探针（不查库，永远 200；用于 /health 探活）
    // L27：新增 degraded_reason（pg 正常 => null；零桩 => 短原因串）与 strict_pg（启动开关回显）
    // Sprint 3：新增 head/built_at/head_source（版本单源，与 version 命令同源，可对账 git HEAD）
    // Sprint 8：新增 pg_target{host,port,source}（与 watchdog/JS 单源同优先级同词汇：explicit>pg-url>default）
    if (u.pathname === '/health') {
      // pg_target 按请求时 env 实时解析：显式 PGHOST/PGPORT 系 > 连接串 > 默认 5434；
      // 连接串层 env > cfg（与 bin/router-exe.mjs resolvePgUrl 一致；cfg pg_url 经 opts.pgUrl 注入）。
      const _conn = (process.env.ROUTER_PG_URL || process.env.DATABASE_URL || '')
        || ((pgUrl && String(pgUrl).trim() !== '') ? String(pgUrl) : '');
      const _expHost = (process.env.PGHOST || process.env.ROUTER_PG_HOST || process.env.PG_HOST || '').trim();
      const _expPort = Number((process.env.PGPORT || process.env.ROUTER_PG_PORT || process.env.PG_PORT || '').trim() || 0);
      const _tgt = (pgTarget && pgTarget.host)
        ? pgTarget
        : resolvePgTarget({ connectionString: _conn, explicitHost: _expHost, explicitPort: _expPort });
      sendJson(200, {
        ok: true, service: 'router', at: new Date().toISOString(), pid: process.pid,
        backend: getClient()?.isStub ? 'zero-stub' : (getClient() ? 'pg' : 'zero-stub'), pages: pagesOn,
        degraded_reason: getClient()?.isStub ? (bootDegradeReason || 'degraded') : null,
        strict_pg: !!strictPg,
        pg_target: { host: _tgt.host, port: _tgt.port, source: _tgt.source },
        ...versionInfo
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
    // L31b（A 案）：/api/ops 追加 routing.last_routes（内存环，进程重启清零）；不新增写端点、不改既有键
    if (u.pathname === '/api/ops') return json(async () => {
      const d = await collectOps({ client: getClient() });
      return { ...d, routing: { last_routes: lastRoutes.slice(), volatile: true } };
    });
    if (u.pathname === '/api/settings') return json(() => settingsStore.read());
    if (u.pathname === '/api/delivery') return json(() => collectDelivery({ spanPath }));
    if (u.pathname === '/api/ticket') return json(() => collectTicket(u.searchParams.get('id'), { client: getClient(), spanPath }));
    // 大盘数据：只读运行列表与单运行 board.json 快照；写接口（stop/message/task 等）不映射
    if (u.pathname === '/api/runs') return json(() => boardRuns(boardDataDir));
    if (parts[0] === 'api' && parts[1] === 'runs' && parts.length === 3) {
      try { return sendJson(200, boardRunDetail(boardDataDir, parts[2])); }
      catch (e) { return sendJson(404, { error: e?.message || String(e) }); }
    }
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
      ...(await collectStatus({ client: getClient(), spanPath })),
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
