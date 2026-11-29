// Agent Router 任务板 MCP 服务（stdio）。
// 两种形态（M2 起，开关 ROUTER_MCP_DIRECT）：
//   · 代理形态（默认，M1 前行为不变）：tools/list、tools/call 转发给 Router 进程的本地 RPC 端点
//     （core/rpc.mjs），任务板状态只存在于 Router 内存中。需要 ROUTER_URL、ROUTER_TOKEN。
//   · 直连形态（ROUTER_MCP_DIRECT=1）：直连新状态源（core/alma-store.mjs），不经 RPC；
//     与代理/RPC 旧路径并行（对拍见证据），读路径由 ROUTER_STATE=legacy|alma 二选一。
// 环境变量：AGENT_NAME（由 lib/spawn-util.mjs 的 boardMcpEntry 注入）。
// stdout 只走协议，日志写 stderr。
import readline from 'node:readline';
import http from 'node:http';
import { toolsFor, callTool } from '../core/tools.mjs';
import { AlmaStore, stateDir } from '../core/alma-store.mjs';
import { createSessionRegistry, sessionToolsEnabled } from '../core/session-tools.mjs';

const { ROUTER_URL, ROUTER_TOKEN, AGENT_NAME = 'unknown' } = process.env;
const DIRECT = ['1', 'on', 'true'].includes(String(process.env.ROUTER_MCP_DIRECT ?? '').trim().toLowerCase());

if (!DIRECT && (!ROUTER_URL || !ROUTER_TOKEN)) {
  console.error('[board] ROUTER_URL and ROUTER_TOKEN are required (or set ROUTER_MCP_DIRECT=1)');
  process.exit(2);
}
const SERVER_INFO = { name: 'agent-router-board', version: DIRECT ? '0.3.0-direct' : '0.2.0' };

// —— 直连形态：新状态源 + 本地工具面 ——
let directCtx = null;
if (DIRECT) {
  const store = new AlmaStore(stateDir());
  const roster = (() => {
    try {
      const parsed = JSON.parse(process.env.ROUTER_ROSTER || '[]');
      return Array.isArray(parsed) && parsed.length ? parsed : [{ name: AGENT_NAME, description: '' }];
    } catch { return [{ name: AGENT_NAME, description: '' }]; }
  })();
  const extra = {};
  if (sessionToolsEnabled()) {
    const registry = createSessionRegistry();
    for (const [name, def] of Object.entries(registry.tools)) extra[name] = def;
  }
  directCtx = { roster, chat: false, extra, cancel: null, store };
}

function post(body) {
  return new Promise((resolve, reject) => {
    const req = http.request(ROUTER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${ROUTER_TOKEN}`, 'X-Agent': AGENT_NAME }
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function forward(msg) {
  try {
    const r = await post(JSON.stringify(msg));
    const value = JSON.parse(r.text);
    if (r.status >= 400) throw new Error(value.error || `HTTP ${r.status}`);
    return value;
  } catch (e) {
    const text = JSON.stringify({ error: `task board unavailable: ${e.message}` });
    return msg.method === 'tools/call'
      ? { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError: true } }
      : { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: text } };
  }
}

/** 直连形态：本地执行 tools/list / tools/call（与 RPC handle 同构的结果形状）。 */
async function directHandle(msg) {
  const ok = result => ({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'tools/list') return ok({ tools: toolsFor(AGENT_NAME, directCtx) });
  if (msg.method === 'tools/call') {
    const name = msg.params?.name, args = msg.params?.arguments ?? {};
    let value;
    try { value = await callTool(directCtx.store, AGENT_NAME, name, args, directCtx); }
    catch (e) { value = { error: String(e.message || e) }; }
    return ok({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(value?.error ? { isError: true } : {}) });
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
}

async function handleMessage(msg) {
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;
  if (msg.method === 'initialize') {
    return { jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO
    } };
  }
  if (msg.method === 'ping') return { jsonrpc: '2.0', id: msg.id, result: {} };
  if (msg.method === 'tools/list' || msg.method === 'tools/call') return DIRECT ? directHandle(msg) : forward(msg);
  if (msg.id === undefined) return null; // notifications/initialized 等
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handleMessage(msg).then(out => { if (out) process.stdout.write(JSON.stringify(out) + '\n'); });
});
rl.on('close', () => process.exit(0));
