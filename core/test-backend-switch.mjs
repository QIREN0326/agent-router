// R-01 · 后端切换门单测（默认 pg / memory 逃生门 / PG 不可用显式报错）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backendMode, openPgBackend, openBackend, BackendUnavailableError } from '../core/backend.mjs';
import { Board } from '../core/board.mjs';
import { BoardPg } from '../core/board-pg.mjs';

const withEnv = async (patch, fn) => {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); }
  finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

const tmpBoard = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-test-'));
  return { dir, file: path.join(dir, 'board.json') };
};

const okClient = () => ({
  query: async sql => {
    if (sql.includes('to_regclass')) return { rows: [{ t: 'router_tickets', e: 'router_task_events', m: 'router_messages' }] };
    throw new Error('unexpected SQL');
  }
});

test('默认分支：ROUTER_BACKEND 未设 → pg', async () => {
  await withEnv({ ROUTER_BACKEND: undefined }, () => {
    assert.equal(backendMode(), 'pg');
    assert.equal(backendMode({}), 'pg');
  });
});

test('memory 分支：显式设置 → 纯内存 Board，无 PG', async () => {
  const { dir, file } = tmpBoard();
  try {
    await withEnv({ ROUTER_BACKEND: 'memory' }, async () => {
      assert.equal(backendMode(), 'memory');
      const b = await openBackend({ mode: 'memory', boardFile: file });
      assert.equal(b.mode, 'memory');
      assert.equal(b.pg, null);
      assert.ok(b.board instanceof Board);
      assert.equal(b.board.tasks.length, 0);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pg 分支：校验三表通过 → BoardPg 就绪（假 client 注入）', async () => {
  const { dir, file } = tmpBoard();
  try {
    await withEnv({ ROUTER_BACKEND: undefined }, async () => {
      assert.equal(backendMode(), 'pg');
      const b = await openBackend({ mode: 'pg', boardFile: file, client: okClient() });
      assert.equal(b.mode, 'pg');
      assert.ok(b.pg instanceof BoardPg);
      assert.ok(b.board instanceof Board); // 调度器同步视图仍为内存板（不迁移旧态）
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pg 不可用：连接失败 → BackendUnavailableError（禁静默回落）', async () => {
  await assert.rejects(
    () => openPgBackend({ connect: async () => { throw new Error('ECONNREFUSED 127.0.0.1:5432'); } }),
    err => err instanceof BackendUnavailableError
      && /PG 后端不可用/.test(err.message)
      && /禁止静默回落内存/.test(err.message)
      && /ROUTER_BACKEND=memory/.test(err.message)
  );
});

test('pg 不可用：三表缺失 → 显式报错并提示先跑 DDL', async () => {
  const client = { query: async () => ({ rows: [{ t: null, e: null, m: null }] }) };
  await assert.rejects(
    () => openPgBackend({ client }),
    err => err instanceof BackendUnavailableError && /router_\* 三表缺失/.test(err.message) && /Phase2 DDL/.test(err.message)
  );
});

test('pg 不可用：查询抛错 → 显式报错（不吞）', async () => {
  const client = { query: async () => { throw new Error('relation does not exist'); } };
  await assert.rejects(
    () => openPgBackend({ client }),
    err => err instanceof BackendUnavailableError && /relation does not exist/.test(err.message)
  );
});

test('非法 ROUTER_BACKEND → 显式报错（不猜、不回落）', async () => {
  await withEnv({ ROUTER_BACKEND: 'sqlite' }, () => {
    assert.throws(() => backendMode(), /只能是 pg 或 memory/);
  });
});
