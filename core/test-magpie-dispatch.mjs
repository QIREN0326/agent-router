// OWNER: FACTORY
// MAG-4 单测：真派发闭环（route → live 席位解析 → 选席 → markWin 落盘）· 全部注入假 exec/假 list，不碰真席位
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAgentListJson, pickSeat, dispatchByRoute, route, markWin
} from '../core/magpie-route.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mag4-'));

const fakeAgents = [
  { agent: 'kilo', agent_status: 'working', pane_id: 'w1:pZZZ' },
  { agent: 'opencode', agent_status: 'done', pane_id: 'w1:pAAA' },
  { agent: 'pi', agent_status: 'idle', pane_id: 'w1:pBBB' }
];
const listJson = JSON.stringify({ result: { agents: fakeAgents } });

test('1 · parseAgentListJson：解析 agent/status/pane_id；坏 JSON → []', () => {
  const a = parseAgentListJson(listJson);
  assert.equal(a.length, 3);
  assert.equal(a[0].agent, 'kilo');
  assert.equal(a[0].status, 'working');
  assert.ok(a[1].pane_id);
  assert.deepEqual(parseAgentListJson('not json'), []);
});

test('2 · pickSeat：首选 working → 自动 fallback 到 order 下一个 idle/done', () => {
  const agents = parseAgentListJson(listJson);
  const picked = pickSeat(['kilo', 'opencode', 'pi'], agents);
  assert.equal(picked.seat, 'opencode');
  assert.equal(picked.agent.status, 'done');
  // 全部忙 → null
  assert.equal(pickSeat(['kilo'], agents), null);
});

test('3 · dispatchByRoute(mode=probe)：解析席位 + markWin 落盘 affinity/served，回包不含 pane_id', async () => {
  const dir = tmp();
  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, ...args]); return { stdout: listJson }; };
  const res = await dispatchByRoute('代码修复', 'x', {
    session: 's-probe', mode: 'probe', dir, exec, excludeAgents: ['kilo']
  });
  assert.equal(res.dispatched, true);
  assert.equal(res.group, 'agent-code');
  assert.equal(res.chosen_seat, 'opencode');
  assert.equal(res.pane_id_resolved, true);
  assert.equal(res.prompt_sent, false);
  assert.ok(!JSON.stringify(res).includes('w1:pAAA'), '回包不得含 pane_id');
  assert.ok(calls.some(c => c[1] === 'agent' && c[2] === 'list'), '必须现查 agent list');
  const aff = JSON.parse(fs.readFileSync(path.join(dir, 'affinity.json'), 'utf8'));
  const srv = JSON.parse(fs.readFileSync(path.join(dir, 'served.json'), 'utf8'));
  assert.equal(aff.sessions['s-probe'].seat, 'opencode');
  assert.ok(srv.opencode, 'served 需记录被用席位');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4 · 同 session 第二次请求：affinity_hit=true 且首选席 = 上次赢席', async () => {
  const dir = tmp();
  const exec = async () => ({ stdout: listJson });
  const first = await dispatchByRoute('代码修复', 'x', {
    session: 's-aff', mode: 'probe', dir, exec, excludeAgents: ['kilo']
  });
  const second = await dispatchByRoute('代码修复', 'x', {
    session: 's-aff', mode: 'probe', dir, exec, excludeAgents: ['kilo']
  });
  assert.equal(first.chosen_seat, 'opencode');
  assert.equal(second.affinity_hit, true);
  assert.equal(second.order[0], first.chosen_seat);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('5 · dispatchByRoute(mode=prompt)：真实形状的 herdr agent prompt 调用（pane 动态解析）', async () => {
  const dir = tmp();
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args);
    return { stdout: args[1] === 'list' ? listJson : '' };
  };
  const res = await dispatchByRoute('页面截图', '写一行探针', {
    session: 's-prompt', mode: 'prompt', dir, exec, excludeAgents: ['kilo']
  });
  const promptCall = calls.find(c => c[0] === 'agent' && c[1] === 'prompt');
  assert.ok(promptCall, '必须有 agent prompt 调用');
  assert.equal(promptCall[2], 'w1:pAAA', 'pane 必须来自 agent list 动态解析');
  assert.equal(promptCall[3], '写一行探针');
  assert.equal(res.prompt_sent, true);
  assert.equal(res.chosen_seat, 'opencode');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('6 · excludeAgents：排除自身席（kilo）后选下一席', async () => {
  const dir = tmp();
  const exec = async () => ({ stdout: listJson });
  const res = await dispatchByRoute('快速总结', 'x', {
    session: 's-ex', mode: 'probe', dir, exec, excludeAgents: ['kilo', 'opencode']
  });
  assert.equal(res.group, 'agent-quick');
  assert.equal(res.chosen_seat, 'pi');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('7 · 全席 working → dispatched=false（no-idle-seat），且不写 affinity', async () => {
  const dir = tmp();
  const busy = JSON.stringify({ result: { agents: [{ agent: 'kilo', agent_status: 'working', pane_id: 'w1:pZZZ' }] } });
  const exec = async () => ({ stdout: busy });
  const res = await dispatchByRoute('代码修复', 'x', { session: 's-busy', mode: 'probe', dir, exec });
  assert.equal(res.dispatched, false);
  assert.equal(res.reason, 'no-idle-seat');
  assert.equal(fs.existsSync(path.join(dir, 'affinity.json')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('8 · 代码内无 pane_id 字面量（pane 只能运行时解析）', () => {
  const src = fs.readFileSync(new URL('../core/magpie-route.mjs', import.meta.url), 'utf8');
  assert.equal(/w1:p[0-9A-Za-z]+/.test(src), false, '源码不得含具体 pane');
  const src2 = fs.readFileSync(new URL('../web/router-status.mjs', import.meta.url), 'utf8');
  assert.equal(/w1:p[0-9A-Za-z]+/.test(src2), false, '源码不得含具体 pane');
});
