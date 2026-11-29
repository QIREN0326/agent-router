#!/usr/bin/env node
// OWNER: FACTORY
// router-exe.mjs — router.exe 单文件入口（Node SEA；运行时按 CommonJS 载入）
// 配置：~/.config/router/router-config.json（无则生成默认）；路径/口令全部来自配置或 env，禁硬编码。
// 子命令：serve（默认）· status · version
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

// Sprint 3 版本单源：真相源 = 构建时 git HEAD 写入的仓库根 VERSION 文件
// （一行短 hash；gitignored 构建产物，不入库；缺文件属正常，构建时由
// scripts/sync-version.mjs 生成；SEA 打包另可用环境变量注入）。
// 优先级与 lib/version.mjs、watchdog ps1 一致：
// 环境变量 ROUTER_EXE_HEAD > VERSION 文件 > 'unknown'。
// 本文件是 CJS（SEA），用 fs 内联同逻辑读同一文件，不另起真相源。
function readVersionFile() {
  const candidates = [
    process.env.ROUTER_VERSION_FILE || null,
    path.join(__dirname, '..', 'VERSION'),
    path.join(exeDir(), '..', 'VERSION'),
  ].filter(Boolean);
  for (const f of candidates) {
    try {
      const first = fs.readFileSync(f, 'utf8').split(/\r?\n/)[0].trim();
      if (/^[0-9a-f]{7,40}$/i.test(first)) return { head: first.toLowerCase(), file: f };
    } catch { /* 缺文件就试下一个 */ }
  }
  return { head: null, file: null };
}

function resolveBuildHead() {
  const env = (process.env.ROUTER_EXE_HEAD || '').trim();
  if (env) return { head: env, source: 'env:ROUTER_EXE_HEAD' };
  const { head, file } = readVersionFile();
  if (head) return { head, source: 'file:' + file };
  return { head: 'unknown', source: 'none' };
}

function resolveBuiltAt(versionFile) {
  const env = (process.env.ROUTER_EXE_BUILT_AT || '').trim();
  if (env) return { builtAt: env, source: 'env:ROUTER_EXE_BUILT_AT' };
  if (versionFile) {
    try {
      const st = fs.statSync(versionFile);
      return { builtAt: new Date(st.mtimeMs).toISOString(), source: 'file-mtime:' + versionFile };
    } catch { /* 继续 */ }
  }
  return { builtAt: 'unknown', source: 'none' };
}

const _bh = resolveBuildHead();
const BUILD_HEAD = _bh.head;
const BUILD_HEAD_SOURCE = _bh.source;
const _bt = resolveBuiltAt(_bh.source.startsWith('file:') ? _bh.source.slice(5) : null);
const BUILD_TIME = _bt.builtAt;

const CONFIG_DIR = path.join(os.homedir(), '.config', 'router');
const CONFIG_PATH = path.join(CONFIG_DIR, 'router-config.json');
const DEFAULT_CONFIG = {
  port: 3931,
  backend: 'pg',
  pg_url: '',
  allowlist: ['router', 'coordinator', 'worker']
};

function ensureConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new Error('配置文件不是合法 JSON: ' + CONFIG_PATH + ' — ' + e.message);
    }
    return { ...DEFAULT_CONFIG, ...raw, config_path: CONFIG_PATH, created: false };
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
  console.log('created default config: ' + CONFIG_PATH);
  return { ...DEFAULT_CONFIG, config_path: CONFIG_PATH, created: true };
}

function validateConfig(cfg) {
  const port = Number(cfg.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('配置 port 非法: ' + cfg.port + '（' + CONFIG_PATH + '）');
  }
  if (!Array.isArray(cfg.allowlist)) {
    throw new Error('配置 allowlist 必须是数组（' + CONFIG_PATH + '）');
  }
  return { ...cfg, port };
}

function zeroClient() {
  // pg_url 为空时的降级只读桩：保证 / 返回 200（数值为 0），不假装有数据。
  return {
    isStub: true,
    query: async () => ({ rows: [] }),
    end: async () => {}
  };
}

// L27：降级原因短串（供 /health 的 degraded_reason 暴露）。
// 纪律：只带错误消息首行且截断 200 字，禁带 pg_url / 口令 —— 本文件不把连接串写进任何输出。
let lastDegradeReason = null;
function degradeReason(e, kind) {
  const msg = String((e && e.message) || e || '').split(/\r?\n/)[0].slice(0, 200);
  return (kind ? kind + ': ' : '') + (msg || 'unknown');
}

// Sprint 3 PG 可配置化：连接串优先级 环境变量 > 配置文件 > 空（零桩）。
// ROUTER_PG_URL / DATABASE_URL 任一非空即覆盖 router-config.json 的 pg_url。
// 无连接串时默认零值只读桩（/ 与 /health 照常 200，计数为 0），绝不静默错连
// 任何默认端口；--strict-pg 下直接硬失败退出。覆盖来源写入日志，不进任何输出。
function resolvePgUrl(cfg) {
  const env = (process.env.ROUTER_PG_URL || process.env.DATABASE_URL || '').trim();
  if (env) return { url: env, source: process.env.ROUTER_PG_URL ? 'env:ROUTER_PG_URL' : 'env:DATABASE_URL' };
  if (cfg.pg_url) return { url: cfg.pg_url, source: 'file:' + CONFIG_PATH };
  return { url: '', source: 'none' };
}

async function makeClient(cfg, { strict = false } = {}) {
  lastDegradeReason = null;
  const { url: pgUrl, source: pgSource } = resolvePgUrl(cfg);
  console.error('pg source: ' + pgSource + (pgUrl ? '' : '（无连接串 → 零值只读桩；设 ROUTER_PG_URL/DATABASE_URL 或配 pg_url 覆盖）'));
  if (!pgUrl) {
    lastDegradeReason = 'pg_url-empty: pg_url 未配置（' + CONFIG_PATH + '；可用 ROUTER_PG_URL / DATABASE_URL 覆盖），零值只读桩代替';
    console.error('note: pg_url 为空，使用零值只读桩（/ 返回 200，计数为 0）');
    if (strict) {
      throw new Error('strict-pg: pg_url 为空（' + CONFIG_PATH + '；可用 ROUTER_PG_URL / DATABASE_URL 覆盖）—— 拒绝零桩启动');
    }
    return zeroClient();
  }
  try {
    const pg = await import('pg');
    const Client = pg.default?.Client || pg.Client;
    const client = new Client({ connectionString: pgUrl });
    await client.connect();
    return client;
  } catch (e) {
    lastDegradeReason = degradeReason(e, 'pg-connect-failed');
    console.error('warn: PG 连接失败，内存后端兜底（零值只读桩）：' + (e?.message || e));
    if (strict) throw new Error('PG connect failed: ' + (e?.message || e));
    return zeroClient();
  }
}

// L23: 把 stdout/stderr 双写到 <exeDir>/logs/router-<port>.log（按大小轮转，默认 5MB）。
// 写在本文件内，SEA assets 清单不动；只落 exe 所在盘，禁写 C 盘。
function logLimitBytes() {
  const n = Number(process.env.ROUTER_LOG_MAX_BYTES || 0);
  return Number.isFinite(n) && n >= 1024 ? Math.floor(n) : 5 * 1024 * 1024;
}

function installFileTee(port) {
  const dir = path.join(exeDir(), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'router-' + port + '.log');
  const limit = logLimitBytes();
  let bytes = 0;
  try { bytes = fs.statSync(file).size; } catch { bytes = 0; }
  let stream = fs.createWriteStream(file, { flags: 'a' });
  stream.on('error', () => {});
  const rotate = () => {
    try {
      stream.end();
      const prev = file + '.1';
      try { fs.rmSync(prev, { force: true }); } catch {}
      try { fs.renameSync(file, prev); } catch {}
      stream = fs.createWriteStream(file, { flags: 'a' });
      stream.on('error', () => {});
      bytes = 0;
    } catch {}
  };
  const sink = chunk => {
    try {
      stream.write(chunk);
      bytes += Buffer.byteLength(chunk);
      if (bytes >= limit) rotate();
    } catch {}
  };
  const tee = name => {
    const target = process[name];
    const orig = target.write.bind(target);
    target.write = function (chunk, enc, cb) {
      if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) sink(chunk);
      return orig(chunk, enc, cb);
    };
  };
  tee('stdout');
  tee('stderr');
  process.on('exit', () => { try { stream.end(); } catch {} });
  return file;
}

function exeDir() {
  return path.dirname(process.execPath);
}

const SEA_ASSETS = [
  'web/router-status.mjs',
  'web/router-pages.mjs',
  // Sprint10：协作大盘静态面与共享投影模块（exe 路径的 /router-board 依赖这些内嵌资产）
  'web/router-board.mjs',
  'web/public/router-board.html',
  'web/public/router-board.css',
  'web/public/router-board-page.mjs',
  // 只读壳的次级入口"拓扑"：exe 走本服务时 /flow 也要有真页面可落（否则 404）
  'web/public/flow.html',
  'web/public/flow.css',
  'web/public/flow.js',
  'core/board-pg.mjs',
  'core/claims.mjs',
  'core/magpie-route.mjs',
  'core/settings-store.mjs',
  'core/humanize.mjs',
  // L2 接线（意图路由 + run 隔离 + settings）：随 exe 内嵌，exe 侧只做就绪自检，不派发任务
  'core/l2-wireup.mjs',
  'core/intel.mjs',
  'core/run-store.mjs',
  // L14: L13 给 router-status 新增了 concurrency / provider-registry-v2 / herdr / thread / policy-gate / pane-lease 依赖，
  // 未同步进 SEA assets 会导致 exe 启动即 ERR_MODULE_NOT_FOUND；此处按静态依赖闭包补齐。
  'core/concurrency.mjs',
  'core/provider-registry-v2.mjs',
  'lib/herdr.mjs',
  'lib/thread.mjs',
  'lib/policy-gate.mjs',
  'core/pane-lease.mjs',
  'core/agent-providers.json',
  // Sprint 3: 版本单源（lib/version.mjs，web/router-status.mjs 的 /health 依赖）
  'lib/version.mjs',
  // Sprint 8: PG 目标单源（web/router-status.mjs /health pg_target 依赖）
  'lib/pg-target.mjs'
];

function isSea() {
  try { return require('node:sea').isSea(); } catch { return false; }
}

// SEA 单文件：把内嵌的 web/core 模块解到临时目录后按文件 URL 载入（保持相对导入结构）
function extractSeaAssets() {
  const { getAsset } = require('node:sea');
  const dir = path.join(os.tmpdir(), 'router-exe-assets');
  for (const key of SEA_ASSETS) {
    const target = path.join(dir, key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const raw = getAsset(key);
    fs.writeFileSync(target, new Uint8Array(raw));
  }
  return dir;
}

/** core/ 下的模块文件：SEA 走解包目录，源码运行走仓库目录。 */
function resolveCoreFile(name) {
  if (isSea()) return path.join(extractSeaAssets(), 'core', name);
  return path.join(exeDir(), '..', 'core', name);
}

function findStatusModule() {
  if (isSea()) return path.join(extractSeaAssets(), 'web', 'router-status.mjs');
  const candidates = [
    path.join(exeDir(), '..', 'web', 'router-status.mjs'),
    path.join(exeDir(), 'web', 'router-status.mjs'),
    path.join(process.cwd(), 'web', 'router-status.mjs')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return path.resolve(p);
  }
  throw new Error('找不到 web/router-status.mjs（已试: ' + candidates.join(' | ') + '）');
}

async function cmdServe(strict = false) {
  const cfg = validateConfig(ensureConfig());
  const logFile = installFileTee(cfg.port);   // L23: stdout/stderr 落盘
  const mod = await import(pathToFileURL(findStatusModule()).href);
  const client = await makeClient(cfg, { strict });
  // L2 接线就绪自检：模块随 SEA 内嵌，这里只验证可载入并报告闸门/后端（状态服务不派发任务）
  let l2line;
  try {
    const l2 = await import(pathToFileURL(resolveCoreFile('l2-wireup.mjs')).href);
    const enabled = l2.L2_ARMS.filter(a => a.enabled).map(a => a.id);
    l2line = `[l2] wireup ok arms=${l2.L2_ARMS.length} enabled=[${enabled.join(',')}] backend=${resolvePgUrl(cfg).url ? 'pg' : 'memory'}`;
  } catch (e) {
    l2line = `[l2] wireup load-failed: ${e?.message || e}`;
  }
  console.log(l2line);
  console.log('[version] head=' + BUILD_HEAD + ' source=' + BUILD_HEAD_SOURCE + ' built_at=' + BUILD_TIME);
  const srv = mod.createStatusServer({
    client, port: cfg.port,
    reconnect: c => makeClient(c, { strict: true }),
    // L27：启动期降级原因（零桩时非空；pg 正常时为 null）；reload 重建成功后置 null
    degradedReason: client?.isStub ? (lastDegradeReason || 'degraded') : null,
    strictPg: strict,
    // Sprint 3：health/状态输出与 version 同源（env > VERSION 文件）
    buildHead: BUILD_HEAD,
    buildHeadSource: BUILD_HEAD_SOURCE,
    builtAt: BUILD_TIME,
    // Sprint 8：/health pg_target 的 pg-url 层（env 为空时回落到 cfg pg_url；env 优先）
    pgUrl: resolvePgUrl(cfg).url
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(cfg.port, '127.0.0.1', resolve);
  });
  console.log('router serving on http://127.0.0.1:' + cfg.port + '/');
  console.log('config: ' + CONFIG_PATH);
  console.log('log: ' + logFile);
  // 常驻：只有 close/信号才返回，防止 main().then(process.exit) 立刻退出
  await new Promise(resolve => {
    const shutdown = () => { try { srv.close(() => resolve(0)); } catch { resolve(0); } };
    srv.on('close', () => resolve(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
  return 0;
}

async function cmdStatus() {
  const cfg = validateConfig(ensureConfig());
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: cfg.port, path: '/', timeout: 5000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => {
        console.log('HTTP ' + res.statusCode);
        console.log(body);
        resolve(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1);
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout 5000ms')));
    req.on('error', e => {
      console.error('router status failed: ' + (e?.message || e) + '（服务未起？配置: ' + CONFIG_PATH + '）');
      resolve(1);
    });
  });
}

function cmdVersion() {
  ensureConfig(); // 首次运行即生成默认配置（version 也触发）
  console.log('router.exe version');
  console.log('fork HEAD: ' + BUILD_HEAD);
  console.log('head source: ' + BUILD_HEAD_SOURCE);
  console.log('built at: ' + BUILD_TIME);
  // Sprint 7：version 即对账——同时打印 git HEAD 与 VERSION 是否对齐。
  // 纯 SEA 分发（无 .git / 无 git）时不抛错，记 unavailable。
  let gitHead = null, gitNote = '';
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(out)) gitHead = out;
    else gitNote = 'git HEAD 非法: ' + out;
  } catch (e) { gitNote = (e?.message || String(e)).split(/\r?\n/)[0].slice(0, 120); }
  console.log('git HEAD: ' + (gitHead || '(unavailable' + (gitNote ? ': ' + gitNote : '') + ')'));
  if (!gitHead) {
    console.log('version aligned: unknown（取不到 git HEAD，以 fork HEAD/来源为准）');
  } else if (String(BUILD_HEAD).toLowerCase() !== 'unknown' && String(BUILD_HEAD).toLowerCase() === gitHead) {
    console.log('version aligned: yes（git HEAD=' + gitHead + ' == fork HEAD）');
  } else {
    console.log('version aligned: no（git HEAD=' + gitHead + ' vs fork HEAD=' + BUILD_HEAD + '；先提交代码再跑 node scripts/sync-version.mjs）');
  }
  console.log('node: ' + process.version);
  console.log('config: ' + CONFIG_PATH);
  return 0;
}

async function main(argv) {
  // L27：--strict-pg 是 serve 的修饰开关，可从任意位置取（agent-router 调用方习惯把开关放命令后面）。
  // 注意：只剔除这一个开关，其余参数保持原解析顺序（--help/-v 仍走旧分支；
  // 实测曾有实现用「首个非 - 开头」取命令，导致 `--help` 被误判落到 serve）。
  const strictPg = argv.slice(2).some(a => a === '--strict-pg');
  const rest = argv.slice(2).filter(a => a !== '--strict-pg');
  const cmd = (rest[0] || 'serve').toLowerCase();
  if (cmd === 'serve' || cmd === 'start' || cmd === 'run') return cmdServe(strictPg);
  if (cmd === 'status') return cmdStatus();
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') return cmdVersion();
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log('usage: router.exe [serve|status|version] [--strict-pg]');
    console.log('  serve    listen on http://127.0.0.1:<port>/ (default)');
    console.log('  --strict-pg  PG 连接失败/未配置 pg_url 时直接退出（exit 1）而非零桩兜底');
    console.log('  status   GET / and print the response');
    console.log('  version  print fork HEAD + build time');
    console.log('config: ' + CONFIG_PATH);
    return 0;
  }
  console.error('unknown command: ' + cmd + '（serve|status|version）');
  return 2;
}

main(process.argv).then(code => process.exit(code)).catch(e => {
  console.error('router.exe error: ' + (e?.stack || e));
  process.exit(1);
});
