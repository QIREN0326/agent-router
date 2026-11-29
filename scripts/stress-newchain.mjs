#!/usr/bin/env node
// 新链隔离专项压测（双写 / 影子写 / 就绪判定 / 唤醒 / 租约 / 派发+并发）。
// Alma original。
//
// 隔离红线（写死在本文件顶部，运行时由守卫强制 + 自检验证守卫确已上膛）：
//   1. 禁碰 prod 端口 3931：进程内装 net/http/fetch 守卫，任何指向 3931 的连接直接抛错并记违规；
//   2. 禁碰 PG：不设 ROUTER_PG_URL/DATABASE_URL，状态源走内存 Board + AlmaStore 影子腿，
//      认领走 MemoryClaimAdapter（core/concurrency.mjs），PgClaimAdapter/PgPool 从不实例化；
//   3. 隔离 HOME/TMP：HOME/USERPROFILE/TMPDIR/TEMP/TMP 全部指向本次 run 的私有目录；
//      需要端口时只绑随机端口（port 0），并断言绑到的端口 ≠ 3931 / PG 端口段；
//   4. 零 stub：压测对象是仓内真实模块本体，不替换、不打桩、不改判定逻辑；
//      唯一注入缝是 AlmaScheduler 文档化的 run 执行体与 onHarvest 钩子（模块自带依赖注入点）；
//      测量用的调度器子类只做计数，不改行为；
//   5. 异常即停：任一阶段抛错 → 立刻终止阶梯、落盘部分证据、exit 1；
//      冒烟阶段红 → 不进加压。
//
// 判据：fail=0 才算过（任一断言失败或阶段异常即红）。
//
// 用法：
//   node scripts/stress-newchain.mjs --mode smoke
//   node scripts/stress-newchain.mjs --mode full --out work/stress-newchain/<ts>
//   node scripts/stress-newchain.mjs --mode smoke --json
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const argv = process.argv.slice(2);
const opt = (k, d = null) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const has = k => argv.includes('--' + k);
const MODE = String(opt('mode', 'smoke')).trim().toLowerCase();
const JSON_OUT = has('json');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const OUT_DIR = path.resolve(opt('out', path.join(ROOT, 'work', 'stress-newchain', STAMP)));

// 隔离红线常量（不可由命令行覆盖，保证「零接触」可复核）
const PROD_PORT = 3931;
const PG_PORTS = new Set([5432, 5433, 5434, 5435, 5436, 5437, 5438, 5439]);
const BLOCKED_PORTS = new Set([PROD_PORT, ...PG_PORTS]);

const violations = [];   // 真实越界尝试（必须为 0）
const selfTests = [];    // 守卫自检触发的预期拦截（证明守卫上膛）

// ───────────────────────── 0. 隔离环境与守卫 ─────────────────────────

function setupIsolationEnv(runDir) {
  const home = path.join(runDir, 'home');
  const tmp = path.join(runDir, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  for (const k of ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH']) process.env[k] = home;
  for (const k of ['TMPDIR', 'TEMP', 'TMP']) process.env[k] = tmp;
  for (const k of ['ROUTER_PG_URL', 'DATABASE_URL', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) delete process.env[k];
  process.env.ROUTER_BACKEND = 'memory';
  process.env.ROUTER_STATE = 'alma';
  process.env.ROUTER_SCHED = 'alma';
  process.env.ROUTER_LEASE = 'on';
  process.env.ROUTER_STATE_SHADOW = '0';   // 影子默认关：必须零残留（由隔离自检阶段断言）
  process.env.ROUTER_EVENT_SINK = '';
  process.env.ROUTER_STATE_DIR = path.join(runDir, 'alma-state');
  process.env.ROUTER_STATE_SHADOW_DIR = path.join(runDir, 'shadow');
  return { home, tmp };
}

/**
 * 隔离守卫：禁碰 prod 端口 3931 与 PG 端口段。
 *
 * 纪律（两次踩坑后的定稿）：
 *   · 解析 URL 的 try/catch **只能包住解析本身**，绝不能包住检查调用——否则守卫自己的
 *     throw 会被吞掉，请求照常放行（这是第一次自检暴露的真缺陷）。
 *   · net.Socket.prototype.connect 的实参可能是数组形态（Node 内部把 [options, cb] 一起传），
 *     只判对象形态会漏（这是第二次自检暴露的真缺陷）。
 *   · 判定逻辑与执行逻辑分离：isBlocked() 是纯函数，可被自检直接断言，不需要真发请求。
 */
const selfTestPorts = new Set();   // 自检期临时加入的「金丝雀」端口（自有本地服务，永不指向 prod/PG）
let selfTestMode = false;          // 自检期：拦截事件记入 selfTests 而非 violations

function installIsolationGuards() {
  const record = (kind, target) => {
    const entry = { kind, target: String(target), at: new Date().toISOString() };
    if (selfTestMode) selfTests.push(entry);
    else violations.push(entry);
    throw new Error(`隔离守卫拦截：${kind} → ${target}（prod 端口/PG 一律禁止）`);
  };
  const isBlockedPort = p => p != null && (BLOCKED_PORTS.has(Number(p)) || selfTestPorts.has(Number(p)));
  const isBlockedHost = h => h != null && /postgres|pgsql/i.test(String(h));
  const checkPort = p => { if (isBlockedPort(p)) record('port', p); };
  const checkHost = h => { if (isBlockedHost(h)) record('host', h); };

  /** 从 connect/request 的任意实参形态里抽出 {port, host}（覆盖数字/对象/数组三形态）。 */
  const extractTarget = args => {
    let a = args[0];
    if (Array.isArray(a)) a = a[0];                       // Node 内部 [options, cb] 形态
    if (typeof a === 'number') return { port: a, host: typeof args[1] === 'string' ? args[1] : null };
    if (a && typeof a === 'object') return { port: a.port, host: a.host || a.hostname || null };
    if (typeof args[1] === 'number') return { port: args[1], host: typeof args[0] === 'string' ? args[0] : null };
    return { port: null, host: null };
  };

  const origSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const { port, host } = extractTarget(args);
    checkPort(port); checkHost(host);
    return origSocketConnect.apply(this, args);
  };

  for (const mod of [http, https]) {
    const orig = mod.request;
    mod.request = function (...args) {
      const o = args[0];
      let parsed = null;
      try {                                                        // try 只包解析
        if (typeof o === 'string') parsed = new URL(o);
        else if (o?.url || o?.href) parsed = new URL(o.url || o.href);
      } catch { parsed = null; }
      if (parsed) { checkPort(parsed.port); checkHost(parsed.hostname); }
      else { checkPort(o?.port); checkHost(o?.hostname || o?.host); }
      return orig.apply(this, args);
    };
  }

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const o = args[0];
    let parsed = null;
    try {                                                        // try 只包解析
      parsed = new URL(typeof o === 'string' ? o : (o?.url || String(o)));
    } catch { parsed = null; }
    if (parsed) { checkPort(parsed.port); checkHost(parsed.hostname); }
    return origFetch.apply(this, args);
  };
}

/**
 * 守卫自检（安全构造）：**绝不**探测 prod/PG。
 * 用一个自建本地服务当金丝雀：把它的随机端口临时加入黑名单，断言三条路径（fetch /
 * http.request / net.connect）全被拦；再把端口移出黑名单，断言同一个端口**能**通——
 * 证明拦截来自守卫本身，而不是服务不可达。
 * prod 3931 与 PG 端口段只做静态断言（黑名单成员检查），不发任何请求。
 */
async function guardSelfTest() {
  const failures = [];

  // 静态断言：prod / PG 端口确在黑名单里（零流量）
  if (!BLOCKED_PORTS.has(PROD_PORT)) failures.push(`黑名单缺 prod 端口 ${PROD_PORT}`);
  for (const p of PG_PORTS) if (!BLOCKED_PORTS.has(p)) failures.push(`黑名单缺 PG 端口 ${p}`);

  const hits = [];
  const canary = http.createServer((_, res) => { res.end('canary'); });
  const port = await new Promise((resolve, reject) => {
    canary.on('error', reject);
    canary.listen(0, '127.0.0.1', () => resolve(canary.address().port));
  });
  if (BLOCKED_PORTS.has(port)) {
    failures.push(`金丝雀端口落在禁触段：${port}`);
    canary.close();
    return failures;
  }
  selfTestPorts.add(port);
  selfTestMode = true;
  try {
    const expectBlocked = async (label, fn) => {
      const before = selfTests.length;
      try { await fn(); failures.push(`守卫自检未拦截：${label}`); }
      catch (e) { if (!/隔离守卫拦截/.test(String(e?.message || e))) failures.push(`守卫自检错误类型不对：${label} → ${e?.message}`); }
      if (selfTests.length === before) failures.push(`守卫自检未记拦截事件：${label}`);
      else hits.push(label);
    };
    await expectBlocked('fetch→金丝雀端口', () => fetch(`http://127.0.0.1:${port}/probe`));
    await expectBlocked('http.request→金丝雀端口', () => new Promise((_, rej) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/probe' }, res => res.resume());
      req.on('error', rej);
      req.end();
    }));
    await expectBlocked('net.connect→金丝雀端口', () => new Promise((_, rej) => {
      const s = net.connect({ host: '127.0.0.1', port });
      s.on('error', rej);
    }));
  } finally {
    selfTestMode = false;
    selfTestPorts.delete(port);
  }

  // 反向对照：移出金丝雀后同一端口必须能通（证明拦截来自守卫，不是服务不可达）
  try {
    const res = await fetch(`http://127.0.0.1:${port}/probe`);
    const body = await res.text();
    if (body !== 'canary') failures.push(`金丝雀对照请求返回异常：${body}`);
  } catch (e) {
    failures.push(`金丝雀对照请求失败（守卫放行路径不可用）：${e?.message}`);
  }
  await new Promise(r => canary.close(r));

  return { failures, intercepted: hits.length, canaryPort: port };
}

/** 随机端口纪律：只绑 port 0，并断言绑到的端口不在禁触段。 */
async function randomPortCheck() {
  const failures = [];
  const port = await new Promise((resolve, reject) => {
    const srv = http.createServer((_, res) => { res.end('ok'); });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
  if (BLOCKED_PORTS.has(port)) failures.push(`随机端口落在禁触段：${port}`);
  if (port === PROD_PORT) failures.push(`随机端口等于 prod 端口：${port}`);
  return { port, failures };
}

/** 影子默认关 = 零残留（不开目录、不写文件、不挂监听）。 */
async function shadowZeroResidueCheck() {
  const { attachShadow, shadowEnabled } = await import('../core/state-store.mjs');
  const failures = [];
  const dir = path.join(OUT_DIR, 'run', 'shadow-zero-residue');
  const before = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
  if (shadowEnabled(process.env) !== false) failures.push('影子开关默认应为关闭');
  const emitter = new EventEmitter();
  const res = attachShadow(emitter, { dir });
  if (res.attached !== false) failures.push('影子关闭时应返回 attached=false');
  emitter.emit('task:created', { id: 'T1' });
  const after = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
  if (after !== before) failures.push(`影子关闭态产生残留（${before}→${after}）`);
  return failures;
}

// ───────────────────────── 1. 统计工具 ─────────────────────────

class Metrics {
  constructor(name) { this.name = name; this.n = 0; this.sum = 0; this.samples = []; }
  sample(ms) { this.n += 1; this.sum += ms; this.samples.push(ms); }
  pct(p) {
    if (!this.samples.length) return null;
    const s = [...this.samples].sort((a, b) => a - b);
    const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return s[i];
  }
  summary(extra = {}) {
    const r = (v, d = 3) => (v == null ? null : Number(v.toFixed(d)));
    return {
      ops: this.n,
      elapsedMs: r(this.sum, 2),
      throughputOpsPerSec: this.sum > 0 ? r((this.n / (this.sum / 1000)), 1) : null,
      latencyMs: {
        p50: r(this.pct(50)), p90: r(this.pct(90)), p95: r(this.pct(95)), p99: r(this.pct(99)),
        max: r(this.samples.length ? Math.max(...this.samples) : null),
        avg: r(this.n ? this.sum / this.n : null)
      },
      ...extra
    };
  }
}

const nowNs = () => process.hrtime.bigint();
const msSince = ns => Number(process.hrtime.bigint() - ns) / 1e6;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

/** 读 .git/HEAD 取短 sha（不 spawn 任何子进程）。 */
function gitHeadShort() {
  try {
    const raw = fs.readFileSync(path.join(ROOT, '.git', 'HEAD'), 'utf8').trim();
    if (raw.startsWith('ref: ')) {
      const sha = fs.readFileSync(path.join(ROOT, '.git', raw.slice(5).trim()), 'utf8').trim();
      return sha.slice(0, 7);
    }
    return raw.slice(0, 7);
  } catch { return 'unknown'; }
}

// ───────────────────────── 2. 阶段实现 ─────────────────────────

/** 隔离自检阶段：守卫上膛 + 随机端口 + 影子零残留。 */
async function phaseIsolation() {
  const failures = [];
  const st = await guardSelfTest();
  failures.push(...st.failures);
  const rp = await randomPortCheck();
  failures.push(...rp.failures);
  failures.push(...await shadowZeroResidueCheck());
  return {
    phase: 'isolation-selfcheck',
    ok: failures.length === 0,
    failures,
    metrics: {
      guardSelfTestsIntercepted: st.intercepted,
      guardSelfTestCanaryPort: st.canaryPort,
      prodPortInBlocklist: BLOCKED_PORTS.has(PROD_PORT),
      pgPortsInBlocklist: [...PG_PORTS].every(p => BLOCKED_PORTS.has(p)),
      randomPortBound: rp.port,
      randomPortNotBlocked: !BLOCKED_PORTS.has(rp.port),
      shadowZeroResidue: true,
      violations: violations.length
    }
  };
}

/** 双写面：DualBoard（真源 Board + 新源 AlmaStore）写吞吐 + 双写一致对拍。 */
async function phaseDualWrite(runDir, { tasks }) {
  const { Board } = await import('../core/board.mjs');
  const { AlmaStore, createDualBoard } = await import('../core/alma-store.mjs');
  const { compare } = await import('./state-compare.mjs');

  const dir = path.join(runDir, `dual-${tasks}`);
  fs.mkdirSync(dir, { recursive: true });
  const legacy = new Board(path.join(dir, 'board.json'));
  const next = new AlmaStore(path.join(dir, 'alma-state'));
  const dual = createDualBoard({ legacy, next, mode: 'alma' });

  const create = new Metrics('dual.createTask');
  const update = new Metrics('dual.updateTask');
  const msg = new Metrics('dual.sendMessage');
  const failures = [];

  for (let i = 0; i < tasks; i++) {
    let t0 = nowNs();
    const t = dual.createTask({ title: `dual-${i}`, spec: `spec-${i}`, assignee: 'dev', blocked_by: i > 0 && i % 4 !== 0 ? [`T${i}`] : [] }, 'stress');
    create.sample(msSince(t0));
    t0 = nowNs();
    dual.updateTask(t.id, { status: 'in_progress' }, 'dev');
    update.sample(msSince(t0));
    t0 = nowNs();
    dual.updateTask(t.id, { status: 'done', result: `r-${i}` }, 'dev');
    update.sample(msSince(t0));
    t0 = nowNs();
    dual.sendMessage({ from: 'manager', to: 'dev', content: `m-${i}`, task_id: t.id });
    msg.sample(msSince(t0));
  }

  const legacySnap = JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
  const cmp = compare(legacySnap, next.snapshot(), []);
  if (!cmp.ok) failures.push(`双写对拍差异=${cmp.problems.length}（首条：${JSON.stringify(cmp.problems[0])}）`);
  if (dual.stats.shadowFailures !== 0) failures.push(`影子失败计数=${dual.stats.shadowFailures}（应 0）`);

  const bytesOf = p => { try { return fs.statSync(p).size; } catch { return 0; } };
  const boardBytes = bytesOf(path.join(dir, 'board.json'));
  const stateBytes = bytesOf(path.join(dir, 'alma-state', 'state.json'));
  const eventBytes = bytesOf(path.join(dir, 'alma-state', 'events.jsonl'));
  const totalOps = tasks * 4;
  const writeAmp = boardBytes + stateBytes + eventBytes;

  return {
    phase: 'dual-write',
    ok: failures.length === 0,
    failures,
    metrics: {
      tasks,
      totalOps,
      create: create.summary(),
      update: update.summary(),
      message: msg.summary(),
      combined: {
        ops: totalOps,
        elapsedMs: Number((create.sum + update.sum + msg.sum).toFixed(2)),
        throughputOpsPerSec: Number((totalOps / ((create.sum + update.sum + msg.sum) / 1000)).toFixed(1))
      },
      persistence: {
        boardJsonBytes: boardBytes,
        stateJsonBytes: stateBytes,
        eventsJsonlBytes: eventBytes,
        writeBytesTotal: writeAmp,
        writeBytesPerOp: Number((writeAmp / totalOps).toFixed(1)),
        bytesPerTask: Number((writeAmp / tasks).toFixed(1))
      },
      parity: { ok: cmp.ok, diffs: cmp.problems.length, compared: cmp.compared },
      shadowFailures: dual.stats.shadowFailures
    }
  };
}

/** 影子写面：state-store 影子写体（append-only）+ 与真 Board 事件同名同参交叉校验。 */
async function phaseShadowWrite(runDir, { events }) {
  const { createShadowWriter, attachShadow, readShadowRecords } = await import('../core/state-store.mjs');
  const { Board } = await import('../core/board.mjs');

  const dir = path.join(runDir, `shadow-${events}`);
  fs.mkdirSync(dir, { recursive: true });
  const failures = [];

  // 高压部分：按 state-store 的事件契约发射（隔离掉 Board.save 的快照噪声）
  const emitter = new EventEmitter();
  const writer = createShadowWriter({ dir: path.join(dir, 'high') });
  const attached = attachShadow(emitter, { enabled: true, writer });
  const write = new Metrics('shadow.write');
  for (let i = 0; i < events; i++) {
    const t0 = nowNs();
    emitter.emit('task:created', { id: `T${i}`, title: `s-${i}`, assignee: 'dev', status: 'pending' });
    emitter.emit('task:updated', { id: `T${i}`, title: `s-${i}`, assignee: 'dev', status: 'in_progress' }, 'pending');
    emitter.emit('message', { id: `M${i}`, from: 'manager', to: 'dev', content: 'x' });
    write.sample(msSince(t0));
  }
  const stats = attached.detach();
  if (stats.failures !== 0) failures.push(`影子写失败计数=${stats.failures}（应 0）`);
  const records = readShadowRecords(writer.file);
  const expected = 1 /* attach */ + events * 3;
  if (records.length !== expected) failures.push(`影子记录数=${records.length}（应 ${expected}）`);
  if (stats.writes !== expected) failures.push(`影子 writes=${stats.writes}（应 ${expected}）`);

  // 交叉校验：同一份影子写体挂在真 Board 上，事件形状必须一致
  const boardDir = path.join(dir, 'board');
  fs.mkdirSync(boardDir, { recursive: true });
  const board = new Board(path.join(boardDir, 'board.json'));
  const writer2 = createShadowWriter({ dir: path.join(dir, 'cross') });
  const attached2 = attachShadow(board, { enabled: true, writer: writer2 });
  const t = board.createTask({ title: 'cross', spec: 's', assignee: 'dev' }, 'stress');
  board.updateTask(t.id, { status: 'in_progress' }, 'dev');
  board.sendMessage({ from: 'manager', to: 'dev', content: 'hi' });
  board.finish('done', 'stress');
  attached2.detach();
  const cross = readShadowRecords(writer2.file);
  const types = cross.map(r => r.type);
  for (const need of ['attach', 'task', 'message', 'finished']) if (!types.includes(need)) failures.push(`交叉校验缺记录类型 ${need}`);
  if (writer2.stats.failures !== 0) failures.push(`交叉校验影子失败=${writer2.stats.failures}`);

  return {
    phase: 'shadow-write',
    ok: failures.length === 0,
    failures,
    metrics: {
      events,
      writes: stats.writes,
      records: records.length,
      failures: stats.failures,
      bytes: (() => { try { return fs.statSync(writer.file).size; } catch { return 0; } })(),
      bytesPerRecord: Number((((() => { try { return fs.statSync(writer.file).size; } catch { return 0; } })()) / Math.max(1, records.length)).toFixed(1)),
      write: write.summary(),
      crossCheck: { records: cross.length, types: [...new Set(types)] }
    }
  };
}

/** 就绪判定面：evaluateReadiness / judgeTask 吞吐 + 与旧 Scheduler.kick() 决策对拍。 */
async function phaseReadiness(runDir, { boardSize }) {
  const { Board } = await import('../core/board.mjs');
  const { Scheduler } = await import('../core/scheduler.mjs');
  const { evaluateReadiness, simulateKick, judgeTask } = await import('../core/readiness.mjs');

  const failures = [];
  const roster = ['dev', 'qa', 'ops', 'rev'];
  const limits = { dev: 3, qa: 2, ops: 4, rev: 2 };

  const dir = path.join(runDir, `readiness-${boardSize}`);
  fs.mkdirSync(dir, { recursive: true });
  const board = new Board(path.join(dir, 'board.json'));
  const r = rng(1337 + boardSize);
  for (let i = 1; i <= boardSize; i++) {
    const deps = [];
    if (i > 1 && i % 3 !== 0) deps.push(`T${i - 1}`);
    if (i > 5 && i % 11 === 0) deps.push(`T${i - 5}`);
    board.createTask({ title: `r-${i}`, spec: 's', assignee: roster[Math.floor(r() * roster.length)], blocked_by: deps }, 'stress');
    if (i % 17 === 0) board.updateTask(`T${i}`, { status: 'failed', result: 'boom' }, 'stress');
    else if (i % 7 === 0) board.updateTask(`T${i}`, { status: 'done', result: 'ok' }, 'stress');
  }
  const snapshot = structuredClone(board.tasks);

  const world = { tasks: snapshot, roster, limits, activeTaskIds: [], activeByAgent: {} };
  const evalM = new Metrics('readiness.evaluateReadiness');
  let lastVerdicts = null;
  for (let round = 0; round < 3; round++) {
    const t0 = nowNs();
    lastVerdicts = evaluateReadiness(world);
    evalM.sample(msSince(t0));
  }
  const decisionCounts = {};
  for (const v of lastVerdicts) decisionCounts[v.decision] = (decisionCounts[v.decision] || 0) + 1;

  // 旧链路：Scheduler.kick() 实际启动集合
  const legacyBoard = new Board(path.join(dir, 'board-legacy.json'));
  for (const t of snapshot) legacyBoard.createTask({ title: t.title, spec: t.spec, assignee: t.assignee, blocked_by: t.blocked_by }, 'stress');
  for (const t of snapshot) if (t.status !== 'pending') legacyBoard.updateTask(t.id, { status: t.status, result: t.result }, 'stress');
  const legacyTrace = { started: [], queued: [], blocked: [] };
  const sched = new Scheduler({ board: legacyBoard, agents: roster, concurrency: limits, run: () => new Promise(() => {}) });
  sched.on('started', t => legacyTrace.started.push(t.id));
  sched.on('queued', t => legacyTrace.queued.push(t.id));
  sched.on('blocked', t => legacyTrace.blocked.push(t.id));
  sched.kick();
  sched.stopped = true;

  // 新链路：simulateKick 增量模拟
  const nextTrace = simulateKick({ tasks: structuredClone(snapshot), roster, limits, activeTaskIds: [], activeByAgent: {} });

  const diffs = [];
  for (const key of ['started', 'queued', 'blocked']) {
    if (JSON.stringify(legacyTrace[key]) !== JSON.stringify(nextTrace[key])) diffs.push({ kind: key, legacy: legacyTrace[key].length, next: nextTrace[key].length });
  }
  if (diffs.length) failures.push(`调度决策对拍差异=${diffs.length}：${JSON.stringify(diffs)}`);

  // 单判延迟（judgeTask 纯函数）
  const judgeM = new Metrics('readiness.judgeTask');
  const jWorld = { tasks: snapshot, roster, limits, activeTaskIds: [], activeByAgent: {} };
  const judgeCount = Math.min(2000, boardSize);
  for (let i = 0; i < judgeCount; i++) {
    const t0 = nowNs();
    judgeTask(snapshot[i], jWorld);
    judgeM.sample(msSince(t0));
  }

  return {
    phase: 'readiness',
    ok: failures.length === 0,
    failures,
    metrics: {
      boardSize,
      decisions: decisionCounts,
      evaluate: evalM.summary({ perFullBoard: true }),
      judge: judgeM.summary(),
      parity: { diffs: diffs.length, legacyStarted: legacyTrace.started.length, nextStarted: nextTrace.started.length, legacyQueued: legacyTrace.queued.length, nextQueued: nextTrace.queued.length }
    }
  };
}

/** 唤醒面：三态判定 + per-issue 延迟队列 + 四层公平 + 幂等键。 */
async function phaseWakeup(runDir, { enqueues, issues }) {
  const { createWakeQueue, decideWakeAdmission, mergeByIdempotencyKey } = await import('../core/wakeup.mjs');
  const failures = [];

  const kinds = {
    proceed: decideWakeAdmission({ availableActiveExecutionRunPresent: false }).kind,
    coalesce: decideWakeAdmission({ isSameExecutionAgent: true, availableActiveExecutionRunPresent: true, allowRunCoalescing: true, sameDurableActor: true }).kind,
    defer: decideWakeAdmission({ isSameExecutionAgent: false, availableActiveExecutionRunPresent: true }).kind
  };
  if (kinds.proceed !== 'proceed' || kinds.coalesce !== 'coalesce' || kinds.defer !== 'defer') failures.push(`三态判定漂移：${JSON.stringify(kinds)}`);

  const q = createWakeQueue({ clock: () => new Date('2026-11-29T00:00:00Z') });
  const enq = new Metrics('wakeup.enqueue');
  const r = rng(4242);
  const perIssue = Math.max(1, Math.floor(enqueues / issues));
  let coalesced = 0, deferred = 0, proceeded = 0;
  for (let i = 0; i < enqueues; i++) {
    const t0 = nowNs();
    const res = q.enqueue({
      issueId: `I${i % issues}`,
      wakeId: `w-${i}`,
      agent: `agent-${i % 8}`,
      priority: 1 + Math.floor(r() * 5),
      requestedAt: new Date(Date.parse('2026-11-29T00:00:00Z') + i).toISOString(),
      delayMs: i % 17 === 0 ? 60_000 : 0
    });
    enq.sample(msSince(t0));
    if (res.kind === 'coalesce') coalesced++; else if (res.kind === 'defer') deferred++; else proceeded++;
  }
  const qsize = [...Array(issues).keys()].reduce((a, i) => a + q.size(`I${i}`), 0);

  // 四层公平：L2 跨 issue 轮转 = 每个 issue 在首轮至多出现一次
  const order = q.fairOrder('2026-11-29T01:00:00Z');
  const firstRound = order.slice(0, issues);
  const firstRoundIssues = new Set(firstRound.map(w => w.issue_id));
  if (firstRoundIssues.size !== firstRound.length) failures.push('四层公平首轮出现同 issue 多次（L2 轮转被破）');
  // L3 优先级：同轮内 priority 升序
  for (let i = 1; i < firstRound.length; i++) {
    if (firstRound[i].priority < firstRound[i - 1].priority) { failures.push('四层公平同轮优先级序被破'); break; }
  }
  // 晋升至多一条
  const promoted = q.promote('I0', '2026-11-29T01:00:00Z');
  if (!promoted) failures.push('到期唤醒未能晋升');

  // 幂等键合并
  const seen = new Set();
  if (!mergeByIdempotencyKey(seen, 'k').dispatch) failures.push('幂等键首次应放行');
  if (mergeByIdempotencyKey(seen, 'k').dispatch) failures.push('幂等键重复应拦截');

  return {
    phase: 'wakeup',
    ok: failures.length === 0,
    failures,
    metrics: {
      enqueues,
      issues,
      perIssue,
      kinds: { ...kinds, coalesced, deferred, proceeded },
      queueSizeAfter: qsize,
      fairOrderLength: order.length,
      firstRoundSize: firstRound.length,
      enqueue: enq.summary()
    }
  };
}

/** 租约面：原子占位 / 心跳续期 / 过期回收 / 幂等键防重派 / stop_unverified 禁重试。 */
async function phaseLease(runDir, { cycles }) {
  const { createLeaseManager } = await import('../core/lease.mjs');
  const failures = [];
  const leases = createLeaseManager({ ttlMs: 60_000, clock: () => new Date() });

  const acq = new Metrics('lease.acquire');
  const hb = new Metrics('lease.heartbeat');
  const rel = new Metrics('lease.release');
  for (let i = 0; i < cycles; i++) {
    const id = `T${i}`;
    let t0 = nowNs();
    const got = leases.acquire(id, `run-${i}`, { idempotencyKey: `k-${i}` });
    acq.sample(msSince(t0));
    if (!got.ok) { failures.push(`租约占位失败 @${id}: ${got.code}`); break; }
    t0 = nowNs();
    leases.heartbeat(id, `run-${i}`);
    hb.sample(msSince(t0));
    t0 = nowNs();
    leases.release(id, `run-${i}`);
    rel.sample(msSince(t0));
  }

  // 并发占位：同一任务多 run 竞争 → 只允许一个赢家
  const contest = leases.acquire('T-contest', 'run-a');
  const losers = ['run-b', 'run-c', 'run-d'].map(rn => leases.acquire('T-contest', rn));
  if (!contest.ok) failures.push('竞争占位首个赢家应成功');
  for (const l of losers) if (l.ok || l.code !== 'LEASE_HELD') failures.push(`竞争占位后到者应 LEASE_HELD（实际 ${JSON.stringify(l)}）`);

  // 过期回收 + stop_unverified 禁重试
  let clockMs = Date.now();
  const exp = createLeaseManager({ ttlMs: 1000, clock: () => new Date(clockMs) });
  exp.acquire('T-exp', 'run-x', { stopUnverified: true });
  clockMs += 2000;
  const reaped = exp.reapExpired();
  if (reaped.length !== 1 || reaped[0].no_retry !== true) failures.push(`过期回收异常：${JSON.stringify(reaped)}`);

  // 幂等键跨任务防双派
  const idem = createLeaseManager({ clock: () => new Date() });
  if (!idem.acquire('T1', 'r1', { idempotencyKey: 'same' }).ok) failures.push('幂等键首次占位应成功');
  const dup = idem.acquire('T2', 'r2', { idempotencyKey: 'same' });
  if (dup.ok || dup.code !== 'IDEMPOTENCY_DUPLICATE') failures.push(`幂等键跨任务应拦截：${JSON.stringify(dup)}`);

  return {
    phase: 'lease',
    ok: failures.length === 0,
    failures,
    metrics: {
      cycles,
      acquire: acq.summary(),
      heartbeat: hb.summary(),
      release: rel.summary(),
      contest: { winners: contest.ok ? 1 : 0, losers: losers.length, losersRejected: losers.filter(l => l.code === 'LEASE_HELD').length },
      expiredReap: { count: reaped.length, noRetry: reaped[0]?.no_retry ?? null },
      idempotencyBlocked: !dup.ok
    }
  };
}

/** 并发面：ClaimCoordinator + MemoryClaimAdapter（零 PG）多 worker 抢单 → 零双领 + 零半释放。 */
async function phaseConcurrency(runDir, { tasks, workers }) {
  const { ClaimCoordinator, MemoryClaimAdapter, WakeQueue, auditClaims } = await import('../core/concurrency.mjs');
  const failures = [];

  const adapter = new MemoryClaimAdapter();
  for (let i = 0; i < tasks; i++) adapter.addTask({ title: `c-${i}`, assignee: 'dev', status: 'pending' });
  const wake = new WakeQueue();
  const claimedBy = new Map();
  const claimM = new Metrics('concurrency.claim');
  const finM = new Metrics('concurrency.finalize');

  const coordinators = Array.from({ length: workers }, (_, i) => new ClaimCoordinator({ adapter, runId: `w${i}`, leaseSeconds: 120, wake }));

  async function worker(i) {
    const c = coordinators[i];
    for (;;) {
      const t0 = nowNs();
      const task = await c.claimNext({ route: 'local-default' });
      claimM.sample(msSince(t0));
      if (!task) break;
      if (!claimedBy.has(task.id)) claimedBy.set(task.id, new Set());
      claimedBy.get(task.id).add(`w${i}`);
      const f0 = nowNs();
      await c.finalize(task.id, { status: 'done', result: `w${i}:done` });
      finM.sample(msSince(f0));
    }
  }
  await Promise.all(Array.from({ length: workers }, (_, i) => worker(i)));

  const doubleClaims = [...claimedBy.entries()].filter(([, runs]) => runs.size > 1).map(([id, runs]) => ({ id, runs: [...runs] }));
  if (doubleClaims.length) failures.push(`双领=${doubleClaims.length}（首条 ${JSON.stringify(doubleClaims[0])}）`);
  if (claimedBy.size !== tasks) failures.push(`已领任务数=${claimedBy.size}（应 ${tasks}）`);

  const rows = await adapter.listClaims();
  const audit = auditClaims(rows);
  if (!audit.ok) failures.push(`认领审计红：${JSON.stringify(audit).slice(0, 400)}`);
  const doneRows = rows.filter(r => r.status === 'done').length;
  if (doneRows !== tasks) failures.push(`终态任务数=${doneRows}（应 ${tasks}）`);

  // fencing：非持有者写终态必须被拒
  let fenced = 0;
  try { await coordinators[0].finalize('T1', { status: 'done', result: 'late' }); } catch (e) { fenced = e?.code === 'CLAIM_LOST' ? 1 : 0; }
  if (fenced !== 1) failures.push('旧 owner 终态写入未被 fencing 拒绝');

  return {
    phase: 'concurrency',
    ok: failures.length === 0,
    failures,
    metrics: {
      tasks,
      workers,
      claimed: claimedBy.size,
      doubleClaims: doubleClaims.length,
      doneRows,
      auditOk: audit.ok,
      danglingClaimed: audit.danglingClaimed.length,
      brokenLocks: audit.brokenLocks.length,
      terminalMismatch: audit.terminalMismatch.length,
      fencedLateWrite: fenced === 1,
      wake: { ...wake.stats },
      claim: claimM.summary(),
      finalize: finM.summary()
    }
  };
}

/**
 * 派发+并发面：AlmaScheduler（判定走 readiness）+ DualBoard 双写 + 影子写 +
 * LeaseManager 租约 + ClaimCoordinator/MemoryClaimAdapter 认领 —— 一条任务走完整条新链。
 *
 * readMode='legacy'：读旧 Board（生产默认口径 ROUTER_STATE=legacy，写仍双写）。
 * readMode='alma'  ：读新状态源（DualBoard 读路径切 alma）。
 */
async function phaseDispatch(runDir, { tasks, chainLen, rosterSize, limitPerAgent, readMode }) {
  const { Board } = await import('../core/board.mjs');
  const { AlmaStore, createDualBoard } = await import('../core/alma-store.mjs');
  const { AlmaScheduler } = await import('../core/sched-native.mjs');
  const { createLeaseManager } = await import('../core/lease.mjs');
  const { ClaimCoordinator, MemoryClaimAdapter, WakeQueue, auditClaims } = await import('../core/concurrency.mjs');
  const { createShadowWriter, attachShadow } = await import('../core/state-store.mjs');
  const { compare } = await import('./state-compare.mjs');

  const failures = [];
  const dir = path.join(runDir, `dispatch-${readMode}-${tasks}`);
  fs.mkdirSync(dir, { recursive: true });

  const legacy = new Board(path.join(dir, 'board.json'));
  const next = new AlmaStore(path.join(dir, 'alma-state'));
  const dual = createDualBoard({ legacy, next, mode: readMode });
  const shadowWriter = createShadowWriter({ dir: path.join(dir, 'shadow') });
  const shadow = attachShadow(dual, { enabled: true, writer: shadowWriter });

  const roster = Array.from({ length: rosterSize }, (_, i) => `agent-${i}`);
  const limits = Object.fromEntries(roster.map(a => [a, limitPerAgent]));

  const adapter = new MemoryClaimAdapter();
  const lease = createLeaseManager({ ttlMs: 120_000, clock: () => new Date() });
  const wake = new WakeQueue();
  const observer = new ClaimCoordinator({ adapter, runId: 'observer', leaseSeconds: 120, wake });
  observer.attachBoard(dual);

  // 计数用调度器子类：只数 kick 次数，不改任何行为
  let kicks = 0;
  class MeasuredScheduler extends AlmaScheduler {
    kick() { kicks += 1; return super.kick(); }
  }

  const inflight = new Map();
  let peakGlobal = 0, peakPerAgent = 0;
  const leaseErrors = [];
  const taskLatency = new Metrics('dispatch.taskLatency');

  const scheduler = new MeasuredScheduler({
    board: dual,
    agents: roster,
    concurrency: limits,
    // 执行体 = 模块自带注入缝（AlmaScheduler 的 run/opts）
    run: async (task, agent) => {
      const runId = `${agent}-${task.id}`;
      const started = nowNs();
      // 并发计数：进入即计、退出即减（覆盖整个会话窗口）
      const n = (inflight.get(agent) || 0) + 1;
      inflight.set(agent, n);
      const total = [...inflight.values()].reduce((a, b) => a + b, 0);
      if (n > peakPerAgent) peakPerAgent = n;
      if (total > peakGlobal) peakGlobal = total;
      try {
        const got = lease.acquire(task.id, runId, { idempotencyKey: `dispatch:${task.id}` });
        if (!got.ok) leaseErrors.push(`${task.id}:${got.code}`);
        lease.heartbeat(task.id, runId);

        const coord = new ClaimCoordinator({ adapter, runId, leaseSeconds: 120, wake });
        const claimed = await coord.claim(task.id, { route: 'local-default' });
        if (!claimed) failures.push(`任务 ${task.id} 认领失败`);
        else await coord.finalize(task.id, { status: 'done', result: `done:${task.id}` });

        await sleep(0);   // 模拟会话执行（异步让出，不 spawn 任何进程）

        lease.release(task.id, runId);
        taskLatency.sample(msSince(started));
      } finally {
        inflight.set(agent, inflight.get(agent) - 1);
      }
    },
    // 收割钩子 = 真实链路上「会话结束 → 板态落 done」的位置（AlmaScheduler 的 onHarvest 注入点）
    onHarvest: ({ task }) => {
      if (task) dual.updateTask(task.id, { status: 'done', result: `done:${task.id}` }, 'dispatch');
    }
  });

  const started = [];
  const queued = [];
  scheduler.on('started', t => started.push(t.id));
  scheduler.on('queued', t => queued.push(t.id));
  // 权威并发口径：调度器自身的 active 映射（与 judgeTask 的 activeByAgent 同源）
  let peakActiveMap = 0;
  let peakActivePerAgent = 0;
  const sampleActive = () => {
    if (scheduler.active.size > peakActiveMap) peakActiveMap = scheduler.active.size;
    const per = new Map();
    for (const { agent } of scheduler.active.values()) per.set(agent, (per.get(agent) || 0) + 1);
    for (const v of per.values()) if (v > peakActivePerAgent) peakActivePerAgent = v;
  };
  scheduler.on('started', sampleActive);
  scheduler.on('idle', sampleActive);
  const errors = [];
  scheduler.on('error', e => errors.push(String(e?.message || e)));

  // 造板：chains 条并行链，每条链内串行依赖
  const chains = Math.max(1, Math.floor(tasks / chainLen));
  const created = [];
  const wall0 = nowNs();
  for (let c = 0; c < chains; c++) {
    let prev = null;
    for (let j = 0; j < chainLen; j++) {
      const t = dual.createTask({
        title: `d-${c}-${j}`,
        spec: `spec-${c}-${j}`,
        assignee: roster[(c + j) % rosterSize],
        blocked_by: prev ? [prev] : []
      }, 'stress');
      adapter.addTask({ title: t.title, assignee: t.assignee, status: 'pending' });
      created.push(t);
      prev = t.id;
    }
  }

  // 等待全链收敛（真实链路由 board 事件驱动推进）
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const pending = created.filter(t => dual.task(t.id)?.status !== 'done').length;
    if (pending === 0) break;
    await sleep(5);
  }
  const wallMs = msSince(wall0);
  await scheduler.drain();
  shadow.detach();

  if (errors.length) failures.push(`调度错误事件=${errors.length}（首条 ${errors[0]}）`);
  if (leaseErrors.length) failures.push(`租约异常=${leaseErrors.length}（首条 ${leaseErrors[0]}）`);
  if (started.length !== created.length) failures.push(`派发任务数=${started.length}（应 ${created.length}）`);
  const notDone = created.filter(t => dual.task(t.id)?.status !== 'done');
  if (notDone.length) failures.push(`未完成任务=${notDone.length}（首条 ${notDone[0]?.id}）`);
  if (peakPerAgent > limitPerAgent) failures.push(`单 agent 峰值并发=${peakPerAgent} > 上限 ${limitPerAgent}`);
  if (peakActivePerAgent > limitPerAgent) failures.push(`调度器 active 口径单 agent 峰值=${peakActivePerAgent} > 上限 ${limitPerAgent}`);
  if (peakActiveMap > rosterSize * limitPerAgent) failures.push(`调度器 active 总峰值=${peakActiveMap} > 席位总上限 ${rosterSize * limitPerAgent}`);
  if (dual.stats.shadowFailures !== 0) failures.push(`双写影子失败=${dual.stats.shadowFailures}`);
  if (shadowWriter.stats.failures !== 0) failures.push(`影子写失败=${shadowWriter.stats.failures}`);

  const rows = await adapter.listClaims();
  const audit = auditClaims(rows);
  if (!audit.ok) failures.push(`认领审计红：${JSON.stringify(audit).slice(0, 400)}`);

  const legacySnap = JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
  const cmp = compare(legacySnap, next.snapshot(), []);
  if (!cmp.ok) failures.push(`双写对拍差异=${cmp.problems.length}（首条 ${JSON.stringify(cmp.problems[0])}）`);

  return {
    phase: `dispatch+concurrency[${readMode}]`,
    ok: failures.length === 0,
    failures,
    metrics: {
      readMode,
      tasks: created.length,
      chains,
      chainLen,
      roster: rosterSize,
      limitPerAgent,
      effectiveConcurrencyCeiling: rosterSize * limitPerAgent,
      wallMs: Number(wallMs.toFixed(2)),
      throughputTasksPerSec: Number((created.length / (wallMs / 1000)).toFixed(1)),
      schedulerKicks: kicks,
      started: started.length,
      queuedEvents: queued.length,
      peakGlobalConcurrency: peakGlobal,
      peakPerAgentConcurrency: peakPerAgent,
      peakSchedulerActiveMap: peakActiveMap,
      peakSchedulerActivePerAgent: peakActivePerAgent,
      taskLatency: taskLatency.summary(),
      lease: { errors: leaseErrors.length },
      claims: { rows: rows.length, auditOk: audit.ok, dangling: audit.danglingClaimed.length, brokenLocks: audit.brokenLocks.length },
      wake: { ...wake.stats },
      dualWrite: { parityDiff: cmp.problems.length, shadowFailures: dual.stats.shadowFailures },
      shadow: { writes: shadowWriter.stats.writes, failures: shadowWriter.stats.failures }
    }
  };
}

// ───────────────────────── 3. 阶梯与编排 ─────────────────────────

const LADDER = {
  smoke: {
    dual: { tasks: 40 },
    shadow: { events: 200 },
    readiness: { boardSize: 60 },
    wakeup: { enqueues: 500, issues: 10 },
    lease: { cycles: 300 },
    concurrency: { tasks: 200, workers: 4 },
    dispatch: { tasks: 60, chainLen: 4, rosterSize: 4, limitPerAgent: 2 }
  },
  full: {
    dual: { tasks: 300 },
    shadow: { events: 20000 },
    readiness: { boardSize: 1200 },
    wakeup: { enqueues: 50000, issues: 2000 },
    lease: { cycles: 50000 },
    concurrency: { tasks: 2000, workers: 16 },
    dispatch: { tasks: 400, chainLen: 8, rosterSize: 8, limitPerAgent: 2 }
  }
};

const PHASES = [
  ['isolation-selfcheck', phaseIsolation, null],
  ['dual-write', phaseDualWrite, 'dual'],
  ['shadow-write', phaseShadowWrite, 'shadow'],
  ['readiness', phaseReadiness, 'readiness'],
  ['wakeup', phaseWakeup, 'wakeup'],
  ['lease', phaseLease, 'lease'],
  ['concurrency', phaseConcurrency, 'concurrency'],
  ['dispatch+concurrency', phaseDispatch, 'dispatch']
];

async function main() {
  if (!['smoke', 'full'].includes(MODE)) {
    console.error(`未知 --mode=${MODE}（可选 smoke|full）`);
    process.exit(2);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const runDir = path.join(OUT_DIR, 'run');
  fs.mkdirSync(runDir, { recursive: true });

  const iso = setupIsolationEnv(runDir);
  installIsolationGuards();

  const results = [];
  let aborted = false;
  let abortReason = null;

  const runPhase = async (label, fn, key, scale) => {
    if (aborted) return;
    const t0 = Date.now();
    try {
      const res = await fn(runDir, scale);
      res.scale = scale;
      res.wallMs = Date.now() - t0;
      results.push(res);
      const m = res.metrics || {};
      const brief = m.throughputTasksPerSec != null ? `${m.throughputTasksPerSec} task/s`
        : m.combined?.throughputOpsPerSec != null ? `${m.combined.throughputOpsPerSec} ops/s`
        : m.evaluate?.throughputOpsPerSec != null ? `${m.evaluate.throughputOpsPerSec} board/s`
        : m.write?.throughputOpsPerSec != null ? `${m.write.throughputOpsPerSec} ops/s`
        : '-';
      console.log(`${res.ok ? '✔' : '✖'} ${label.padEnd(30)} scale=${JSON.stringify(scale)} · ${brief} · fail=${res.failures.length}`);
      for (const f of res.failures) console.log(`    - ${f}`);
    } catch (e) {
      aborted = true;
      abortReason = `${label} 阶段异常即停：${e?.message || e}`;
      console.error(`✖ ${label} 阶段异常即停：${e?.stack || e}`);
      results.push({ phase: label, ok: false, failures: [`阶段异常：${e?.message || e}`], metrics: {}, scale });
    }
  };

  const runAll = async (title, ladder) => {
    console.log(`— ${title} —`);
    for (const [label, fn, key] of PHASES) {
      if (key === null) { await runPhase(label, fn, key, {}); continue; }
      const scale = ladder[key];
      await runPhase(label, fn, key, scale);
      if (key === 'dispatch') {
        // 读路径两档都测：legacy（生产默认）/ alma（新状态源读路径）
        await runPhase(`${label}[alma]`, fn, key, { ...scale, readMode: 'alma' });
      }
    }
  };

  await runAll(`冒烟（mode=${MODE}）`, LADDER.smoke);
  if (!aborted) {
    const smokeRed = results.filter(r => !r.ok);
    if (smokeRed.length) {
      aborted = true;
      abortReason = `冒烟阶段 ${smokeRed.length} 阶段红，停止加压`;
      console.error('✖ 冒烟红 → 停止加压');
    }
  }
  if (MODE === 'full' && !aborted) await runAll('加压', LADDER.full);

  const failCount = results.reduce((n, r) => n + (r.failures?.length || 0), 0);
  const phaseFail = results.filter(r => !r.ok).length;
  const verdict = (!aborted && failCount === 0 && phaseFail === 0) ? 'PASS' : 'FAIL';

  const evidence = {
    schema: 'stress-newchain/v1',
    verdict,
    mode: MODE,
    at: new Date().toISOString(),
    head: gitHeadShort(),
    isolation: {
      prodPortBlocked: PROD_PORT,
      pgPortsBlocked: [...PG_PORTS],
      pgUrlSet: !!process.env.ROUTER_PG_URL,
      backendMode: process.env.ROUTER_BACKEND,
      stateMode: process.env.ROUTER_STATE,
      schedMode: process.env.ROUTER_SCHED,
      home: iso.home,
      tmp: iso.tmp,
      outDir: OUT_DIR,
      guardViolations: violations,
      zeroGuardViolations: violations.length === 0,
      guardSelfTestsIntercepted: selfTests.length
    },
    failCount,
    phaseFail,
    aborted,
    abortReason,
    results
  };
  const evidencePath = path.join(OUT_DIR, 'evidence.json');
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));

  const report = renderReport(evidence);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), report);

  if (JSON_OUT) console.log(JSON.stringify({ verdict, failCount, phaseFail, outDir: OUT_DIR, evidencePath }, null, 2));
  else {
    console.log('');
    console.log(report);
    console.log(`证据：${evidencePath}`);
  }
  process.exit(verdict === 'PASS' ? 0 : 1);
}

/** 从各阶段 metrics 里挑出「代表延迟块」与「代表吞吐」。 */
function pickLatency(m) {
  return m.taskLatency?.latencyMs
    || m.evaluate?.latencyMs
    || m.judge?.latencyMs
    || m.enqueue?.latencyMs
    || m.acquire?.latencyMs
    || m.claim?.latencyMs
    || m.write?.latencyMs
    || m.create?.latencyMs
    || null;
}
function pickThroughput(m) {
  if (m.throughputTasksPerSec != null) return `${m.throughputTasksPerSec} task/s`;
  if (m.combined?.throughputOpsPerSec != null) return `${m.combined.throughputOpsPerSec} ops/s`;
  if (m.evaluate?.throughputOpsPerSec != null) return `${m.evaluate.throughputOpsPerSec} board/s`;
  if (m.write?.throughputOpsPerSec != null) return `${m.write.throughputOpsPerSec} evt/s`;
  if (m.enqueue?.throughputOpsPerSec != null) return `${m.enqueue.throughputOpsPerSec} ops/s`;
  if (m.acquire?.throughputOpsPerSec != null) return `${m.acquire.throughputOpsPerSec} ops/s`;
  if (m.claim?.throughputOpsPerSec != null) return `${m.claim.throughputOpsPerSec} ops/s`;
  if (m.create?.throughputOpsPerSec != null) return `${m.create.throughputOpsPerSec} ops/s`;
  return '-';
}

function renderReport(ev) {
  const lines = [];
  lines.push(`# 新链隔离专项压测报告（${ev.mode} · ${ev.at} · head=${ev.head}）`);
  lines.push('');
  lines.push(`- 结论：**${ev.verdict}** · fail=${ev.failCount} · 红阶段=${ev.phaseFail} · 隔离违规=${ev.isolation.guardViolations.length}`);
  lines.push(`- 隔离守卫：prod ${ev.isolation.prodPortBlocked} + PG ${ev.isolation.pgPortsBlocked.join(',')} 全程拦截；自检命中 ${ev.isolation.guardSelfTestsIntercepted} 次；真实越界 ${ev.isolation.guardViolations.length} 次`);
  lines.push(`- 运行档位：backend=${ev.isolation.backendMode} · state=${ev.isolation.stateMode} · sched=${ev.isolation.schedMode} · ROUTER_PG_URL=${ev.isolation.pgUrlSet ? 'SET(!)' : 'unset'}`);
  lines.push(`- HOME=${ev.isolation.home}`);
  lines.push(`- TMP=${ev.isolation.tmp}`);
  lines.push('');
  lines.push('| 阶段 | 规模 | 吞吐 | p50(ms) | p95(ms) | p99(ms) | max(ms) | fail |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const r of ev.results) {
    const m = r.metrics || {};
    const L = pickLatency(m);
    lines.push(`| ${r.phase} | ${JSON.stringify(r.scale)} | ${pickThroughput(m)} | ${L?.p50 ?? '-'} | ${L?.p95 ?? '-'} | ${L?.p99 ?? '-'} | ${L?.max ?? '-'} | ${r.failures?.length || 0} |`);
    for (const f of (r.failures || [])) lines.push(`| ↳ | ${f} | | | | | | |`);
  }
  lines.push('');
  lines.push('## 各阶段关键指标');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(ev.results.map(r => ({ phase: r.phase, scale: r.scale, metrics: r.metrics })), null, 2));
  lines.push('```');
  return lines.join('\n');
}

main().catch(e => { console.error(e?.stack || e); process.exit(1); });
