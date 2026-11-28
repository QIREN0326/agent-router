// 自带 serve 单测：随机本机端口，只读大盘静态面 + /api/runs；绝不占用 3931。
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { get, startLocalServer } from '../serve-local.mjs';

const post = (port, path) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method: 'POST' }, res => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  });
  req.on('error', reject);
  req.end();
});

test('local serve serves /router-board and /api/runs on a non-prod port', async () => {
  const local = await startLocalServer({ port: 0 });
  try {
    assert.ok(local.port > 0);
    assert.notEqual(local.port, 3931);
    const board = await get(local.url);
    assert.equal(board.status, 200);
    assert.match(board.body, /router-board/);

    const runs = await get(`http://127.0.0.1:${local.port}/api/runs`);
    assert.equal(runs.status, 200);
    assert.ok(Array.isArray(JSON.parse(runs.body)));
  } finally {
    await local.close();
  }
});

test('board route stays read-only', async () => {
  const local = await startLocalServer({ port: 0 });
  try {
    const status = await post(local.port, '/router-board');
    assert.ok(status === 404 || status === 405, `POST /router-board → ${status}`);
  } finally {
    await local.close();
  }
});
