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
const { pathToFileURL } = require('node:url');

const BUILD_HEAD = process.env.ROUTER_EXE_HEAD || '021c936';
const BUILD_TIME = process.env.ROUTER_EXE_BUILT_AT || '2026-11-08T05:20:00Z';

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

async function makeClient(cfg) {
  if (!cfg.pg_url) {
    console.error('note: pg_url 为空，使用零值只读桩（/ 返回 200，计数为 0）');
    return zeroClient();
  }
  try {
    const pg = await import('pg');
    const Client = pg.default?.Client || pg.Client;
    const client = new Client({ connectionString: cfg.pg_url });
    await client.connect();
    return client;
  } catch (e) {
    console.error('warn: PG 连接失败，降级零值只读桩: ' + (e?.message || e));
    return zeroClient();
  }
}

function exeDir() {
  return path.dirname(process.execPath);
}

const SEA_ASSETS = [
  'web/router-status.mjs',
  'web/router-pages.mjs',
  'core/board-pg.mjs',
  'core/claims.mjs',
  'core/magpie-route.mjs',
  'core/settings-store.mjs',
  'core/humanize.mjs',
  // L2 接线（意图路由 + run 隔离 + settings）：随 exe 内嵌，exe 侧只做就绪自检，不派发任务
  'core/l2-wireup.mjs',
  'core/intel.mjs',
  'core/run-store.mjs',
  'core/agent-providers.json'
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

async function cmdServe() {
  const cfg = validateConfig(ensureConfig());
  const mod = await import(pathToFileURL(findStatusModule()).href);
  const client = await makeClient(cfg);
  // L2 接线就绪自检：模块随 SEA 内嵌，这里只验证可载入并报告闸门/后端（状态服务不派发任务）
  let l2line;
  try {
    const l2 = await import(pathToFileURL(resolveCoreFile('l2-wireup.mjs')).href);
    const enabled = l2.L2_ARMS.filter(a => a.enabled).map(a => a.id);
    l2line = `[l2] wireup ok arms=${l2.L2_ARMS.length} enabled=[${enabled.join(',')}] backend=${cfg.pg_url ? 'pg' : 'memory'}`;
  } catch (e) {
    l2line = `[l2] wireup load-failed: ${e?.message || e}`;
  }
  console.log(l2line);
  const srv = mod.createStatusServer({ client, port: cfg.port });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(cfg.port, '127.0.0.1', resolve);
  });
  console.log('router serving on http://127.0.0.1:' + cfg.port + '/');
  console.log('config: ' + CONFIG_PATH);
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
  console.log('built at: ' + BUILD_TIME);
  console.log('node: ' + process.version);
  console.log('config: ' + CONFIG_PATH);
  return 0;
}

async function main(argv) {
  const cmd = (argv[2] || 'serve').toLowerCase();
  if (cmd === 'serve' || cmd === 'start' || cmd === 'run') return cmdServe();
  if (cmd === 'status') return cmdStatus();
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') return cmdVersion();
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log('usage: router.exe [serve|status|version]');
    console.log('  serve    listen on http://127.0.0.1:<port>/ (default)');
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
