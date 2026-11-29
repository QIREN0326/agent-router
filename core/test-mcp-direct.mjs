// MCP 直连形态 e2e（M2①⑦）：双进程 stdio 驱动 lib/board-server.mjs（ROUTER_MCP_DIRECT=1）。
// 验收口径（spec M2）：外部 CLI 经 MCP 完成 create→update→inbox 全链；C4 三级回执链 e2e；
// 代理形态（默认）行为不变（无 ROUTER_URL 即退码 2）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD_SERVER = path.join(HERE, '..', 'lib', 'board-server.mjs');
const ROSTER = JSON.stringify([{ name: 'manager', description: 'captain' }, { name: 'dev', description: 'coder' }]);

/** 一次性 stdio MCP 客户端：起进程 → 顺序发请求 → 收齐响应 → 关闭。 */
function mcpClient(agentName, env, script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BOARD_SERVER], {
      env: { ...process.env, AGENT_NAME: agentName, ROUTER_MCP_DIRECT: '1', ROUTER_ROSTER: ROSTER, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const pending = new Map();
    let nextId = 1;
    let buf = '';
    const results = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      }
    });
    const request = (method, params) => new Promise(res => {
      const id = nextId++;
      pending.set(id, res);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    child.on('error', reject);
    (async () => {
      await script({ request, results });
      child.stdin.end();
      resolve({ results });
    })().catch(reject);
  });
}

const callTool = (client, name, args) => client.request('tools/call', { name, arguments: args })
  .then(r => JSON.parse(r.result.content[0].text));

test('MCP 直连 e2e：manager 建单/更新 → dev 收件（create→update→inbox 全链，跨进程共享新状态源）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-direct-'));
  const env = { ROUTER_STATE_DIR: dir, ROUTER_STATE: 'alma' };

  // 进程 A（manager）：create_task → update_task → send_message
  await mcpClient('manager', env, async client => {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.version, '0.3.0-direct');

    const list = await client.request('tools/list', {});
    const names = list.result.tools.map(t => t.name);
    for (const n of ['create_task', 'update_task', 'send_message', 'read_inbox']) assert.ok(names.includes(n), `缺工具 ${n}`);
    assert.ok(!names.includes('open_session'), '会话工具默认不挂载（feature flag 关）');

    const created = await callTool(client, 'create_task', { title: 'm2-e2e', spec: 'do it', assignee: 'dev' });
    assert.equal(created.id, 'T1');
    const updated = await callTool(client, 'update_task', { task_id: 'T1', status: 'done', result: 'finished' });
    assert.equal(updated.ok, true);
    const sent = await callTool(client, 'send_message', { to: 'dev', content: 'task done', task_id: 'T1' });
    assert.equal(sent.ok, true);
  });

  // 进程 B（dev）：read_inbox 收到 manager 的消息
  await mcpClient('dev', env, async client => {
    const inbox = await callTool(client, 'read_inbox', {});
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].from, 'manager');
    assert.equal(inbox[0].content, 'task done');
    const tasks = await callTool(client, 'list_tasks', {});
    assert.equal(tasks[0].status, 'done', '跨进程看到同一状态源');
  });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('MCP 直连 e2e：C4 三级回执链（open accepted → send accepted/progress/terminal → close accepted/terminal）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-session-'));
  const env = { ROUTER_STATE_DIR: dir, ROUTER_MCP_SESSION: '1' };

  await mcpClient('manager', env, async client => {
    const list = await client.request('tools/list', {});
    const names = list.result.tools.map(t => t.name);
    for (const n of ['open_session', 'send_session', 'close_session']) assert.ok(names.includes(n), `缺会话工具 ${n}`);

    const opened = await callTool(client, 'open_session', {});
    assert.equal(opened.receipt.level, 'accepted');
    const sent = await callTool(client, 'send_session', { session_id: opened.session_id, input: 'round-1', idempotency_key: 'e2e-k1' });
    assert.deepEqual(sent.receipts.map(r => r.level), ['accepted', 'progress', 'terminal'], '三级回执链走完');
    const dup = await callTool(client, 'send_session', { session_id: opened.session_id, input: 'round-1', idempotency_key: 'e2e-k1' });
    assert.equal(dup.deduped, true, '幂等键防重复投递');
    const closed = await callTool(client, 'close_session', { session_id: opened.session_id });
    assert.deepEqual(closed.receipts.map(r => r.level), ['accepted', 'terminal']);
  });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('代理形态默认不变：无 ROUTER_URL/ROUTER_TOKEN 直接退码 2（prod 路径零影响）', async () => {
  const code = await new Promise(resolve => {
    const child = spawn(process.execPath, [BOARD_SERVER], {
      env: { ...process.env, AGENT_NAME: 'dev', ROUTER_URL: '', ROUTER_TOKEN: '', ROUTER_MCP_DIRECT: '' },
      stdio: ['ignore', 'ignore', 'ignore']
    });
    child.on('exit', c => resolve(c));
  });
  assert.equal(code, 2);
});
