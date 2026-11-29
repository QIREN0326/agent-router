#!/usr/bin/env node
// OWNER: FACTORY
// M4 S7a · SEA 四步重打（新文件名，禁覆盖 dist 既有 exe）。
//
// 用法：
//   node scripts/sea_build.mjs --out dist/router-m4.exe            # 打包 + 自检
//   node scripts/sea_build.mjs --out dist/router-m4.exe --force     # 显式覆盖同名产物（默认拒绝）
//   node scripts/sea_build.mjs --verify-only dist/router-m4.exe    # 只跑第 ④ 步验门
//
// 四步（docs/smoke.md §2 与 bin/sea-config.json 的 _sea_build_gate 同口径）：
//   ① 提交代码：git status --porcelain 必须为空（脏区即停）；
//   ② VERSION 口径：M4 不写 VERSION（G2 红留 M5 切流结），head 一律由
//      ROUTER_EXE_HEAD=<git short HEAD> 注入（优先级高于 VERSION 文件）；
//   ③ 打包三步：生成 blob → 拷贝 node.exe → postject 注入 NODE_SEA_BLOB；
//   ④ 验门：注入 head 下 version 必须 aligned: yes；隔离 HOME/TMP 起服务，
//      /health 必须 200 且 backend=zero-stub（不触任何 PG）。
//
// 红线（S7a）：只写 --out 指定的新文件名；构建前后对 dist 既有 exe 做 sha 快照，
// 任何既有 exe 变化一律判红（prod 零触）。自检服务端口随机、HOME/TMP 全隔离、
// 不读线上 router-config.json，因此不碰 prod（3931 / PG 5434 / watchdog）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const has = f => argv.includes(f);
const log = m => console.log(m);

const out = path.resolve(ROOT, opt('--out', 'dist/router-m4.exe'));
const force = has('--force');
const verifyOnly = has('--verify-only') ? path.resolve(ROOT, opt('--verify-only', '')) : null;
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const BLOB = path.join(ROOT, 'bin', 'router-sea.blob');
const SEA_CONFIG = path.join(ROOT, 'bin', 'sea-config.json');

const sha16 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);
const sha256 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
const posix = p => String(p).split(String.fromCharCode(92)).join(String.fromCharCode(47));
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

/** dist 既有 exe 快照（禁覆盖判据）。 */
function exeSnapshot() {
  const dir = path.join(ROOT, 'dist');
  const rows = {};
  for (const name of fs.readdirSync(dir)) {
    if (!name.toLowerCase().endsWith('.exe')) continue;
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) continue;
    rows[name] = { sha16: sha16(full), size: fs.statSync(full).size };
  }
  return rows;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const getJson = url => new Promise(resolve => {
  const req = http.get(url, res => {
    let body = '';
    res.on('data', c => (body += c));
    res.on('end', () => {
      try { resolve({ status: res.statusCode, json: JSON.parse(body) }); }
      catch { resolve({ status: res.statusCode, json: null }); }
    });
  });
  req.setTimeout(3000, () => { req.destroy(); resolve({ status: 0, json: null }); });
  req.on('error', () => resolve({ status: 0, json: null }));
});

/** 子进程环境：剥离线上 PG 指向与 head 覆盖，避免误连 prod。 */
function cleanEnv() {
  const env = { ...process.env };
  const drop = ['ROUTER_PG_URL', 'DATABASE_URL', 'PGHOST', 'PGPORT', 'ROUTER_PG_HOST',
    'ROUTER_PG_PORT', 'ROUTER_EXE_HEAD', 'ROUTER_VERSION_FILE', 'ROUTER_PORT'];
  for (const k of drop) delete env[k];
  return env;
}

/** 第 ④ 步 a：注入 head 验 version 对齐（隔离 HOME，避免读写线上 router-config.json）。 */
function verifyVersion(exe, head) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sea-verify-home-'));
  const res = run(exe, ['version'], {
    env: { ...cleanEnv(), HOME: home, USERPROFILE: home, ROUTER_EXE_HEAD: head }, cwd: ROOT
  });
  const text = `${res.stdout}${res.stderr}`;
  return {
    exit: res.status,
    aligned: /version aligned: yes/.test(text),
    forkHead: (text.match(/fork HEAD: (\S+)/) || [])[1] || null,
    headSource: (text.match(/head source: (.+)/) || [])[1] || null,
    gitHead: (text.match(/git HEAD: (\S+)/) || [])[1] || null
  };
}

/** 第 ④ 步 b：随机端口 + 隔离 HOME/TMP 起服务，校验 /health 200 且零桩（不触 PG）。 */
async function verifyServe(exe, head) {
  const tmpRoot = path.join(path.dirname(exe), '.sea-verify-tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sea-verify-serve-'));
  const cfgDir = path.join(home, '.config', 'router');
  fs.mkdirSync(cfgDir, { recursive: true });
  const port = await freePort();
  const cfg = { port, backend: 'memory', pg_url: '', allowlist: ['router', 'coordinator', 'worker'] };
  fs.writeFileSync(path.join(cfgDir, 'router-config.json'), JSON.stringify(cfg) + '\n', 'utf8');
  // SEA 把内嵌 web/core 解包到 os.tmpdir()/router-exe-assets；把临时目录放到 exe 同盘目录下，
  // 让解包模块能沿目录向上解析到 dist/node_modules（与 prod 运行口径一致）。
  const env = { ...cleanEnv(), HOME: home, USERPROFILE: home, TMP: tmpRoot, TEMP: tmpRoot, TMPDIR: tmpRoot, ROUTER_EXE_HEAD: head };
  const child = spawn(exe, ['serve'], { env, cwd: ROOT, stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  let health = null;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 500));
    const res = await getJson(`http://127.0.0.1:${port}/health`);
    if (res.status === 200 && res.json) { health = res.json; break; }
  }
  const root = await getJson(`http://127.0.0.1:${port}/`);
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise(r => setTimeout(r, 800));
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  return {
    port, pid: child.pid,
    healthStatus: health ? 200 : 0,
    head: health?.head ?? null,
    headSource: health?.head_source ?? null,
    backend: health?.backend ?? null,
    rootStatus: root.status,
    zeroStub: health?.backend === 'zero-stub'
  };
}

async function main() {
  const head = git('rev-parse', '--short', 'HEAD');
  if (verifyOnly) {
    log(`[4] 只验门: ${path.basename(verifyOnly)} · head=${head}`);
    const version = verifyVersion(verifyOnly, head);
    const serve = await verifyServe(verifyOnly, head);
    const ok = version.aligned && version.forkHead === head && serve.healthStatus === 200 && serve.zeroStub;
    log(JSON.stringify({ exe: path.basename(verifyOnly), version, serve, verdict: ok ? 'PASS' : 'FAIL' }, null, 2));
    process.exit(ok ? 0 : 1);
  }

  // ① 提交代码：脏区即停（VERSION 是 gitignored 构建产物，不在 porcelain 里）
  const dirty = run('git', ['status', '--porcelain']).stdout.trim();
  if (dirty) {
    console.error('① 红：工作区不干净，先提交代码再打包\n' + dirty);
    process.exit(1);
  }
  log(`① 提交代码：clean · HEAD=${head}`);

  // 禁覆盖：目标已存在且未显式 --force 即停（dist 既有 exe 一律不动）
  if (fs.existsSync(out) && !force) {
    console.error(`③ 红：目标已存在（禁覆盖）: ${path.relative(ROOT, out)}；确需重打请加 --force`);
    process.exit(1);
  }

  // ② VERSION 口径：不写 VERSION，head 由 ROUTER_EXE_HEAD 注入
  let versionBefore = null;
  try { versionBefore = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { /* 缺文件正常 */ }
  log(`② VERSION 不动：file=${versionBefore || '(missing)'} · 注入 ROUTER_EXE_HEAD=${head}（G2 红留 M5）`);

  const beforeExes = exeSnapshot();
  log(`   既有 exe 快照：${Object.keys(beforeExes).length} 个（构建后逐一复核 sha 不变）`);

  // ③-1 生成 blob（注入 head；blob 是 gitignored 构建产物）
  // 备份保持 *.blob 后缀：blob 是 gitignored 构建产物，备份也不该弄脏工作树（① 门要干净）
  if (fs.existsSync(BLOB)) fs.copyFileSync(BLOB, path.join(ROOT, 'bin', 'router-sea.bak.blob'));
  const blob = run(process.execPath, ['--experimental-sea-config', SEA_CONFIG], { env: { ...process.env, ROUTER_EXE_HEAD: head } });
  if (blob.status !== 0) {
    console.error('③-1 红：blob 生成失败\n' + `${blob.stdout}${blob.stderr}`);
    process.exit(1);
  }
  log(`③-1 blob: bin/router-sea.blob sha16=${sha16(BLOB)} size=${fs.statSync(BLOB).size}`);

  // ③-2 拷贝 node.exe 成新文件名
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(process.execPath, out);
  log(`③-2 copy: ${process.execPath} -> ${path.relative(ROOT, out)} sha16=${sha16(out)}`);

  // ③-3 postject 注入
  const inject = run('npx', ['--yes', 'postject', out, 'NODE_SEA_BLOB', BLOB, '--sentinel-fuse', SENTINEL],
    { timeout: 300000, shell: process.platform === 'win32' });
  if (inject.status !== 0) {
    console.error('③-3 红：postject 注入失败\n' + `${inject.stdout}${inject.stderr}`);
    try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
    process.exit(1);
  }
  log(`③-3 postject: 注入完成 sha16=${sha16(out)} size=${fs.statSync(out).size}`);

  // ④ 验门
  const version = verifyVersion(out, head);
  const serve = await verifyServe(out, head);
  const afterExes = exeSnapshot();
  const stripped = { ...afterExes };
  delete stripped[path.basename(out)];
  const untouched = JSON.stringify(beforeExes) === JSON.stringify(stripped);
  const ok = version.aligned && version.forkHead === head && serve.healthStatus === 200 && serve.zeroStub && untouched;

  const evidence = {
    schema: 'sea-build-evidence/v1',
    at: new Date().toISOString(),
    head,
    node: process.version,
    exe: {
      path: posix(path.relative(ROOT, out)),
      sha16: sha16(out), sha256: sha256(out), size: fs.statSync(out).size,
      built_at: new Date().toISOString()
    },
    blob: { path: 'bin/router-sea.blob', sha16: sha16(BLOB), size: fs.statSync(BLOB).size },
    versionFile: { path: 'VERSION', value: versionBefore, touched: false },
    version, serve,
    existingExesUntouched: untouched,
    beforeExes, afterExes,
    verdict: ok ? 'PASS' : 'FAIL'
  };
  const evPath = out + '.build.json';
  fs.writeFileSync(evPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  log(JSON.stringify({
    verdict: evidence.verdict,
    exe: evidence.exe,
    version: { aligned: version.aligned, forkHead: version.forkHead, headSource: version.headSource },
    serve: { healthStatus: serve.healthStatus, head: serve.head, backend: serve.backend, zeroStub: serve.zeroStub, rootStatus: serve.rootStatus },
    existingExesUntouched: untouched,
    evidence: posix(path.relative(ROOT, evPath)),
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error('sea_build 异常: ' + (e?.stack || e)); process.exit(1); });
