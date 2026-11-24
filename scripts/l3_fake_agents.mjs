// OWNER: FACTORY
// L3 验收用的 echo 类假席位：两单（意图 code / page），全部完成后收尾。
import { boardMcpEntry } from '../lib/spawn-util.mjs';
import { createThreadWriter } from '../lib/thread.mjs';

async function tool(agent, name, args) {
  const { ROUTER_URL, ROUTER_TOKEN } = boardMcpEntry({ agentName: agent }).env;
  const r = await fetch(ROUTER_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ROUTER_TOKEN}`, 'X-Agent': agent, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  });
  return JSON.parse((await r.json()).result.content[0].text);
}

function echoRun({ prompt, agentName, threadPath }) {
  const thread = createThreadWriter(threadPath);
  const id = (prompt.match(/\b(T\d+)\b/) || [])[1] || 'T?';
  const text = `echo:${agentName}:${id}`;
  thread.add('assistant', { text });
  return { sessionId: `sess-${id}-${agentName}`, text };
}

class EchoMain {
  constructor(opts) { this.opts = opts; this.thread = createThreadWriter(opts.threadPath); this.sessionId = 'main-l3'; this.done = new Set(); this.final = false; }
  start() {} stop() {} requestModelReload() {}
  async send(text) {
    this.thread.add('user', { text });
    const say = t => this.thread.add('assistant', { text: t });
    if (/^l3 go/.test(text)) {
      await tool('manager', 'create_task', { title: '修复接口报错 bug', spec: 'echo only, read-only', assignee: 'code' });
      await tool('manager', 'create_task', { title: '页面布局样式调整', spec: 'echo only, read-only', assignee: 'page' });
      return say('dispatched two');
    }
    const m = text.match(/任务 (T\d+)「[^」]*」（\w+）已完成/);
    if (m) {
      this.done.add(m[1]);
      if (this.done.size >= 2 && !this.final) { this.final = true; say('FINAL: l3 two done'); }
    }
  }
}

export default {
  runners: {
    code: { run: echoRun, label: 'Echo Code', resumable: false },
    page: { run: echoRun, label: 'Echo Page', resumable: false }
  },
  MainSession: EchoMain
};
