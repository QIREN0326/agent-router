// Phase1b · herdr 适配器骨架单测（全 mock：不触网、不触席、不调真实 herdr）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runHerdr, parseReport, harvestReport, parseAgentList, herdrArgs,
  resolvePane, paneWriteGate, admitHerdrTask
} from '../lib/herdr.mjs';
import {
  clearOccupant, readPaneLease, writeOccupant
} from '../core/pane-lease.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-test-'));

test('mock 分支：返回预置报告，且不调用任何外部命令', async () => {
  const prevMock = process.env.HERDR_MOCK;
  process.env.HERDR_MOCK = '1';
  let calls = 0;
  try {
    const r = await runHerdr({
      prompt: 'anything',
      execFileImpl: async () => { calls++; return { stdout: '', stderr: '' }; }
    });
    assert.equal(calls, 0, 'mock 分支不得调用 execFile');
    assert.match(r.text, /^verdict: PASS/m);
    assert.equal(r.isError, false);
    assert.equal(r.sessionId, 'herdr-mock');
  } finally {
    if (prevMock === undefined) delete process.env.HERDR_MOCK; else process.env.HERDR_MOCK = prevMock;
  }
});

test('结果文件解析：PASS / FAIL / BLOCKED 三态', () => {
  for (const v of ['PASS', 'FAIL', 'BLOCKED']) {
    const parsed = parseReport(`verdict: ${v}\n\nbody line\n`);
    assert.equal(parsed.verdict, v);
    assert.equal(parsed.firstLine, `verdict: ${v}`);
  }
  assert.equal(parseReport('hello\nverdict: PASS').verdict, 'UNKNOWN');
  assert.equal(parseReport('').verdict, 'UNKNOWN');
});

test('收割截断：正文超 4000 字符 → 截断并回传全文路径', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'r.txt');
    fs.writeFileSync(file, `verdict: PASS\n\n${'x'.repeat(5000)}`, 'utf8');
    const r = harvestReport(file);
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.text.length, 4000);
    assert.equal(r.truncated, true);
    assert.equal(r.fullPath, path.resolve(file));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('超时分支：假 pane + 极短 timeout → 抛轮询超时', async () => {
  const dir = tmpDir();
  const prevPoll = process.env.HERDR_POLL_MS;
  const prevLive = process.env.HERDR_LIVE;
  process.env.HERDR_POLL_MS = '20';
  process.env.HERDR_LIVE = '1';
  const calls = [];
  const fakeExec = async (_cmd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: 'NAME      PANE    STATUS\nkilo      w9:p1   working\n', stderr: '' };
    }
    if (args[0] === 'agent' && args[1] === 'prompt') return { stdout: 'prompted', stderr: '' };
    return { stdout: '{"agent_status":"working"}', stderr: '' };
  };
  try {
    await assert.rejects(
      () => runHerdr({
        prompt: 'task',
        resultFile: path.join(dir, 'never.txt'),
        timeoutMs: 250,
        paneHint: 'w9:p1',
        execFileImpl: fakeExec
      }),
      /轮询超时/
    );
    assert.ok(calls.some(c => c.startsWith('agent list')));
    assert.ok(calls.some(c => c.startsWith('agent prompt w9:p1')));
    assert.ok(calls.some(c => c.startsWith('agent get w9:p1')));
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_POLL_MS; else process.env.HERDR_POLL_MS = prevPoll;
    if (prevLive === undefined) delete process.env.HERDR_LIVE; else process.env.HERDR_LIVE = prevLive;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('两败换席：派发连续两次失败 → 抛出含「换席」的明确错误', async () => {
  const dir = tmpDir();
  const prevLive = process.env.HERDR_LIVE;
  process.env.HERDR_LIVE = '1';
  const fakeExec = async (_cmd, args) => {
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: 'NAME      PANE    STATUS\nkilo      w9:p1   working\n', stderr: '' };
    }
    if (args[0] === 'agent' && args[1] === 'prompt') throw new Error('agent_not_found');
    return { stdout: '', stderr: '' };
  };
  const prevPoll = process.env.HERDR_POLL_MS;
  process.env.HERDR_POLL_MS = '10';
  try {
    await assert.rejects(
      () => runHerdr({
        prompt: 'task', resultFile: path.join(dir, 'never.txt'), timeoutMs: 200, paneHint: 'w9:p1', execFileImpl: fakeExec
      }),
      /换席/
    );
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_POLL_MS; else process.env.HERDR_POLL_MS = prevPoll;
    if (prevLive === undefined) delete process.env.HERDR_LIVE; else process.env.HERDR_LIVE = prevLive;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pane 现查：list 为空 → 明确报错（不猜 pane_id）', async () => {
  const prevLive = process.env.HERDR_LIVE;
  process.env.HERDR_LIVE = '1';
  const fakeExec = async () => ({ stdout: 'no panes here\n', stderr: '' });
  try {
    await assert.rejects(
      () => runHerdr({ prompt: 't', resultFile: 'nope.txt', timeoutMs: 100, execFileImpl: fakeExec }),
      /席位查询无结果/
    );
  } finally {
    if (prevLive === undefined) delete process.env.HERDR_LIVE; else process.env.HERDR_LIVE = prevLive;
  }
});

test('参数组装：herdrArgs 生成 execFile 数组（无 shell 拼接）', () => {
  assert.deepEqual(herdrArgs('prompt', 'w9:p1', 'do it'), ['agent', 'prompt', 'w9:p1', 'do it']);
  assert.deepEqual(herdrArgs('get', 'w9:p1'), ['agent', 'get', 'w9:p1']);
});

test('parseAgentList：从文本表提取 pane_id', () => {
  const panes = parseAgentList('NAME   PANE    STATUS\nkilo   w9:p1   working\nopi    w9:p2   idle\n');
  assert.deepEqual(panes.map(p => p.paneId), ['w9:p1', 'w9:p2']);
});

test('parseAgentList：识别 herdr >=0.9 的 JSON 输出（含 agent_status / focused）', () => {
  const json = JSON.stringify({ id: 'cli:agent:list', result: { agents: [
    { pane_id: 'w1:pB1', agent: 'kilo', agent_status: 'working', focused: true, terminal_title: 'K', cwd: 'D:/x' },
    { pane_id: 'w1:pB2', agent: 'pi', agent_status: 'idle', focused: false, terminal_title: 'P', cwd: 'D:/y' }
  ] } });
  const panes = parseAgentList(json);
  assert.deepEqual(panes.map(p => p.paneId), ['w1:pB1', 'w1:pB2']);
  assert.equal(panes[0].agentStatus, 'working');
  assert.equal(panes[0].focused, true);
  assert.equal(panes[1].agent, 'pi');
});

test('resolvePane：精确 pane_id 优先；agent 名歧义要报错；标题片段可匹配', async () => {
  const list = JSON.stringify({ result: { agents: [
    { pane_id: 'w1:pB1', agent: 'kilo', agent_status: 'idle', focused: false, terminal_title: 'alpha task' },
    { pane_id: 'w1:pB2', agent: 'kilo', agent_status: 'idle', focused: false, terminal_title: 'beta task' },
    { pane_id: 'w1:pB3', agent: 'pi', agent_status: 'idle', focused: false, terminal_title: 'gamma' }
  ] } });
  const exec = async () => ({ stdout: list });
  assert.equal((await resolvePane({ exec, herdr: 'herdr', target: 'w1:pB2' })).paneId, 'w1:pB2');
  assert.equal((await resolvePane({ exec, herdr: 'herdr', target: 'gamma' })).paneId, 'w1:pB3');
  await assert.rejects(() => resolvePane({ exec, herdr: 'herdr', target: 'kilo' }), /歧义/);
  await assert.rejects(() => resolvePane({ exec, herdr: 'herdr', target: 'nope' }), /未找到/);
});

test('paneWriteGate：working / focused / 他方占用标记 均拒收；allowFocused 放行', () => {
  const env = { ROUTER_PANE_LOCK_DIR: tmpDir() };
  assert.equal(paneWriteGate({ pane: { paneId: 'w9:p1', agentStatus: 'working' }, env }).reason, 'agent-working');
  assert.equal(paneWriteGate({ pane: { paneId: 'w9:p1', agentStatus: 'idle', focused: true }, env }).reason, 'pane-focused');
  assert.equal(paneWriteGate({ pane: { paneId: 'w9:p1', agentStatus: 'idle', focused: true }, allowFocused: true, env }).ok, true);
  writeOccupant('w9:p1', { owner: 'alma', note: 'chat open' }, env);
  const g = paneWriteGate({ pane: { paneId: 'w9:p1', agentStatus: 'idle', focused: false }, env });
  assert.equal(g.reason, 'foreign-occupant');
  assert.match(g.error, /alma/);
  clearOccupant('w9:p1', env);
  assert.equal(paneWriteGate({ pane: { paneId: 'w9:p1', agentStatus: 'idle', focused: false }, env }).ok, true);
});

test('admitHerdrTask：通过 gate 后取 pane 租约；同 pane 第二张票被拒；释放后可再取', async () => {
  const dir = tmpDir();
  const env = { ROUTER_PANE_LOCK_DIR: dir };
  const list = JSON.stringify({ result: { agents: [
    { pane_id: 'w9:p1', agent: 'pi', agent_status: 'idle', focused: false, terminal_title: 'free' }
  ] } });
  const exec = async () => ({ stdout: list });
  const prev = process.env.ROUTER_PANE_LOCK_DIR;
  process.env.ROUTER_PANE_LOCK_DIR = dir;
  try {
    const a = await admitHerdrTask({ target: 'w9:p1', ticket: 'T1', execFileImpl: exec, env });
    assert.equal(a.ok, true);
    assert.equal(a.pane.paneId, 'w9:p1');
    assert.ok(readPaneLease('w9:p1', env));
    const b = await admitHerdrTask({ target: 'w9:p1', ticket: 'T2', execFileImpl: exec, env });
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'held');
    assert.match(b.error, /T1/);
  } finally {
    if (prev === undefined) delete process.env.ROUTER_PANE_LOCK_DIR; else process.env.ROUTER_PANE_LOCK_DIR = prev;
  }
});

test('runHerdr 真实分支（注入 exec）：派发后按结果文件首行收割，并释放 pane 租约', async () => {
  const dir = tmpDir();
  const out = path.join(dir, 'result.txt');
  const lockDir = path.join(dir, 'locks');
  const prev = { live: process.env.HERDR_LIVE, poll: process.env.HERDR_POLL_MS, lock: process.env.ROUTER_PANE_LOCK_DIR, mock: process.env.HERDR_MOCK };
  process.env.HERDR_LIVE = '1';
  delete process.env.HERDR_MOCK;
  process.env.HERDR_POLL_MS = '10';
  process.env.ROUTER_PANE_LOCK_DIR = lockDir;
  const calls = [];
  const list = JSON.stringify({ result: { agents: [
    { pane_id: 'w9:p1', agent: 'pi', agent_status: 'idle', focused: false, terminal_title: 'test seat' }
  ] } });
  const exec = async (_exe, argv) => {
    calls.push(argv);
    if (argv[0] === 'agent' && argv[1] === 'list') return { stdout: list };
    if (argv[0] === 'agent' && argv[1] === 'prompt') {
      fs.writeFileSync(out, 'verdict: PASS\n\nreal-branch test\n', 'utf8');
      return { stdout: '{}' };
    }
    if (argv[0] === 'agent' && argv[1] === 'get') return { stdout: '{"agent_status":"idle"}' };
    throw new Error(`unexpected ${argv.join(' ')}`);
  };
  try {
    const r = await runHerdr({ prompt: 'do it', cwd: dir, paneHint: 'w9:p1', resultFile: out, execFileImpl: exec, timeoutMs: 5000 });
    assert.equal(r.isError, false);
    assert.equal(r.raw.verdict, 'PASS');
    assert.match(r.text, /verdict: PASS/);
    assert.ok(calls.some(a => a[1] === 'prompt' && a[2] === 'w9:p1'));
    assert.equal(readPaneLease('w9:p1'), null);
  } finally {
    for (const [k, v] of [['HERDR_LIVE', prev.live], ['HERDR_POLL_MS', prev.poll], ['ROUTER_PANE_LOCK_DIR', prev.lock]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (prev.mock !== undefined) process.env.HERDR_MOCK = prev.mock;
  }
});
