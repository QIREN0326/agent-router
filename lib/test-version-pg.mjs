// OWNER: FACTORY
// Sprint 3 单测：版本单源 + PG 默认行为；Sprint 8 追加 PG 对齐（node --test lib/test-version-pg.mjs）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { versionSnapshot, resolveBuildHead } from './version.mjs';
import { resolvePgTarget, parsePgUrl } from './pg-target.mjs';
import { createStatusServer } from '../web/router-status.mjs';
import { createPgClient } from '../core/board-pg.mjs';
import { execFileSync } from 'node:child_process';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
const VERSION_FILE = path.join(ROOT, 'VERSION');
const versionHead = () => fs.readFileSync(VERSION_FILE, 'utf8').split(/\r?\n/)[0].trim();

// VERSION 是构建产物（gitignored）：全新检出可能缺失，开测前按构建流程生成，保证 suite 自给自足。
try { fs.accessSync(VERSION_FILE); } catch {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-version.mjs')], { cwd: ROOT, stdio: 'ignore' });
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try { return fn(); } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('版本单源：VERSION 文件存在且为短 hash', () => {
  const head = versionHead();
  assert.match(head, /^[0-9a-f]{7,40}$/i, 'VERSION 首行应为 git 短 hash');
});

test('版本单源：env ROUTER_EXE_HEAD 优先于 VERSION 文件', () => {
  const fileHead = versionHead();
  const snap = withEnv({ ROUTER_EXE_HEAD: 'abc1234' }, () => versionSnapshot());
  assert.equal(snap.head, 'abc1234');
  assert.equal(snap.head_source, 'env:ROUTER_EXE_HEAD');
  const snap2 = withEnv({ ROUTER_EXE_HEAD: undefined }, () => versionSnapshot());
  assert.equal(snap2.head, fileHead.toLowerCase());
  assert.ok(snap2.head_source.startsWith('file:'), '应标注 file 来源：' + snap2.head_source);
});

test('版本单源：无 env 无文件时 head=unknown（不抛错）', () => {
  const snap = withEnv(
    { ROUTER_EXE_HEAD: undefined, ROUTER_VERSION_FILE: path.join(os.tmpdir(), 'no-such-VERSION-x') },
    () => resolveBuildHead({ versionFile: path.join(os.tmpdir(), 'no-such-VERSION-x') })
  );
  assert.equal(snap.head, 'unknown');
});

test('版本单源：/health 的 head 与 VERSION 文件一致（显式传入与自解析两路）', async t => {
  const stub = { isStub: true, query: async () => ({ rows: [] }), end: async () => {} };
  for (const opts of [{}, { buildHead: 'feed123', buildHeadSource: 'test', builtAt: '2026-01-01T00:00:00Z' }]) {
    // Sprint 7：自解析分支必须 hermetic——外层 ROUTER_EXE_HEAD/ROUTER_VERSION_FILE
    // 会按优先级（env > 文件）污染快照；快照在 createStatusServer 内同步生成，
    // 故同步清 env 后创建即隔离（显式传入分支不受影响）。
    const srv = withEnv({ ROUTER_EXE_HEAD: undefined, ROUTER_EXE_BUILT_AT: undefined, ROUTER_VERSION_FILE: undefined },
      () => createStatusServer({ client: stub, degradedReason: 'test', ...opts }));
    t.after(() => new Promise(r => srv.close(r)));
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    if (opts.buildHead) {
      assert.equal(body.head, 'feed123');
      assert.equal(body.head_source, 'test');
      assert.equal(body.built_at, '2026-01-01T00:00:00Z');
    } else {
      assert.equal(body.head, versionHead().toLowerCase());
      assert.ok(body.head_source.startsWith('file:') || body.head_source.startsWith('env:'));
      assert.ok(typeof body.built_at === 'string' && body.built_at.length > 0);
    }
  }
});

test('PG 默认：无连接串直接抛错（绝不静默连默认端口），信息指明覆盖法', async () => {
  await withEnv({ ROUTER_PG_URL: undefined, DATABASE_URL: undefined }, async () => {
    await assert.rejects(() => createPgClient(), /ROUTER_PG_URL|DATABASE_URL/);
    await assert.rejects(() => createPgClient(''), /ROUTER_PG_URL|DATABASE_URL/);
  });
});

test('PG 默认：显式连接串优先于 env（参数 > env）', async () => {
  // 无真实 PG：用缺驱动/连不上两种失败都只验证"尝试连的是传入串"——
  // 这里只验证空串被拒、非空串进入连接分支（抛 pg 驱动或连接错，而非缺串错）。
  const err = await withEnv({ ROUTER_PG_URL: 'postgres://127.0.0.1:1/db' }, () =>
    createPgClient('postgres://127.0.0.1:1/db').then(() => null, e => e));
  assert.ok(err, '应尝试连接并失败');
  assert.doesNotMatch(err.message, /缺少 PG 连接串/);
});

// Sprint 9: 计划任务闭环 —— XML 快照/重建脚本/软链脚本/日志轮转标记存在且自洽。
test('Sprint9 闭环：任务XML/重建脚本/软链脚本/日志轮转齐备', () => {
  const xml = fs.readFileSync(path.join(ROOT, 'scripts', 'router-prod-watchdog.xml'), 'utf8');
  assert.ok(xml.includes('RouterProdWatchdog'), 'XML 应为本任务快照');
  assert.ok(xml.includes('__SCHED_USER_ID__'), 'XML 用户须为占位符（脱敏，重建时填当前账户）');
  assert.ok(xml.includes('router-prod-watchdog.ps1'), 'XML 动作应指向本仓库 watchdog 脚本');
  for (const f of ['scripts/Register-RouterProdWatchdog.ps1', 'scripts/New-RouterProdSymlink.ps1']) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), f + ' 应存在');
  }
  const wd = fs.readFileSync(path.join(ROOT, 'scripts', 'router-prod-watchdog.ps1'), 'utf8');
  assert.ok(wd.includes('Rotate-LogIfNeeded'), 'watchdog 应含日志轮转');
  assert.ok(wd.includes('PgTarget='), 'watchdog ShowConfig 应含 PgTarget（Sprint8 对齐）');
});

// Sprint 8: PG 目标单源 —— 优先级 explicit > pg-url > default，词汇三选一。
test('Sprint8 PG对齐：resolvePgTarget 优先级与词汇', () => {
  const keys = ['ROUTER_PG_URL', 'DATABASE_URL', 'PGHOST', 'ROUTER_PG_HOST', 'PG_HOST', 'PGPORT', 'ROUTER_PG_PORT', 'PG_PORT'];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    assert.deepEqual(resolvePgTarget({}), { host: '127.0.0.1', port: 5434, source: 'default' });
    assert.deepEqual(
      resolvePgTarget({ connectionString: 'postgres://user:pass@db.internal:5433/app' }),
      { host: 'db.internal', port: 5433, source: 'pg-url' });
    assert.deepEqual(
      resolvePgTarget({ connectionString: 'postgres://db.internal/app' }),
      { host: 'db.internal', port: 5432, source: 'pg-url' });
    assert.deepEqual(
      resolvePgTarget({ connectionString: 'postgres://db.internal:5433/app', explicitHost: '10.0.0.9' }),
      { host: '10.0.0.9', port: 5434, source: 'explicit' });
    assert.deepEqual(
      resolvePgTarget({ connectionString: '', explicitPort: 5544 }),
      { host: '127.0.0.1', port: 5544, source: 'explicit' });
    assert.equal(parsePgUrl('not-a-url'), null);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('Sprint8 PG对齐：/health 暴露 pg_target（默认/default，显式/explicit，串解析/pg-url）', async t => {
  const stub = { isStub: true, query: async () => ({ rows: [] }), end: async () => {} };
  const keys = ['ROUTER_PG_URL', 'DATABASE_URL', 'PGHOST', 'ROUTER_PG_HOST', 'PG_HOST', 'PGPORT', 'ROUTER_PG_PORT', 'PG_PORT', 'ROUTER_EXE_HEAD', 'ROUTER_EXE_BUILT_AT', 'ROUTER_VERSION_FILE'];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    const check = async (env, opts, expect) => {
      for (const k of keys) delete process.env[k];
      Object.assign(process.env, env);
      const srv = createStatusServer({ client: stub, degradedReason: 'test', ...opts });
      t.after(() => new Promise(r => srv.close(r)));
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      const body = await (await fetch(`http://127.0.0.1:${srv.address().port}/health`)).json();
      assert.deepEqual(body.pg_target, expect);
    };
    await check({}, {}, { host: '127.0.0.1', port: 5434, source: 'default' });
    await check({ ROUTER_PG_URL: 'postgres://db.internal:5433/app' }, {}, { host: 'db.internal', port: 5433, source: 'pg-url' });
    await check({ PGHOST: '10.0.0.9', ROUTER_PG_URL: 'postgres://db.internal:5433/app' }, {}, { host: '10.0.0.9', port: 5434, source: 'explicit' });
    await check({}, { pgUrl: 'postgres://cfg.internal:5444/app' }, { host: 'cfg.internal', port: 5444, source: 'pg-url' });
    await check({ ROUTER_PG_URL: 'postgres://env.internal:5433/app' }, { pgUrl: 'postgres://cfg.internal:5444/app' }, { host: 'env.internal', port: 5433, source: 'pg-url' });
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});
