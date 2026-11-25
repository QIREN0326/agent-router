// B-P1b · cindy 适配器单测（拒收清单 / verdict 映射 / 报告合成 / 真 spawn 假 CLI）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cindyRejections, verdictFromResult, buildReport, runCindy } from '../lib/cindy.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-test-'));

const baseProfile = (over = {}) => ({
  id: 'test', version: 1, agentBackend: 'pi',
  agentBinaryPath: 'C:/fake/pi.exe', agentBinaryVersion: '1.6.0',
  supportedModelIds: ['qwen2.5:3b'],
  model: { provider: 'ollama-local', requestedId: 'qwen2.5:3b', contextLimit: 32768, maxOutputTokens: 2048, effort: 'low' },
  permissionMode: 'bypassPermissions',
  makerMemory: false, nativeMemory: false, projectContext: false,
  containerSandbox: true,
  nativeProviders: [{ id: 'ollama-local', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions',
    models: [{ id: 'qwen2.5:3b', contextWindow: 32768, maxTokens: 2048 }] }],
  mcpServers: [],
  ...over
});

test('拒收清单：backend / 星号模型 / codex maxOutputTokens / pi 缺 contextLimit / pi ultra / claude auto / codex default / pi 非 bypass', () => {
  const bad = (over, task = 'x') => cindyRejections(baseProfile(over), { taskText: task });
  assert.match(bad({ agentBackend: 'dsh' }).join('|'), /backend 不支持/);
  assert.match(bad({ supportedModelIds: ['*'], model: { requestedId: '*', provider: 'p', contextLimit: 1 } }).join('|'), /精确模型 id/);
  assert.match(bad({ agentBackend: 'codex', permissionMode: 'ask', model: { requestedId: 'qwen2.5:3b', provider: 'p', maxOutputTokens: 10 } }).join('|'), /codex 不支持 model.maxOutputTokens/);
  assert.match(bad({ model: { provider: 'ollama-local', requestedId: 'qwen2.5:3b' } }).join('|'), /pi 需要正数 model.contextLimit/);
  assert.match(bad({ model: { provider: 'ollama-local', requestedId: 'qwen2.5:3b', contextLimit: 10, effort: 'ultra' } }).join('|'), /pi 不支持 effort=ultra/);
  assert.match(bad({ agentBackend: 'claude-code', permissionMode: 'auto' }).join('|'), /claude-code 不支持 permissionMode=auto/);
  assert.match(bad({ agentBackend: 'codex', permissionMode: 'default' }).join('|'), /codex 不支持 permissionMode=default/);
  assert.match(bad({ permissionMode: 'ask' }).join('|'), /必须 permissionMode=bypassPermissions/);
  assert.match(bad({ makerMemory: true, nativeMemory: true, agentBackend: 'claude-code', permissionMode: 'ask' }).join('|'), /互斥/);
  assert.match(bad({}, '').join('|'), /task 为空/);
  assert.match(cindyRejections(baseProfile({ containerSandbox: false }), { taskText: 'x' }).join('|'), /containerSandbox=true/);
  assert.deepEqual(cindyRejections(baseProfile(), { taskText: 'x' }), []);
});

test('拒收清单：MCP 非 http、piProjectSkills 绝对路径/含 ..、turns 非法', () => {
  const r = cindyRejections(baseProfile({
    mcpServers: [{ id: 'a', transport: 'sse', url: 'http://x' }],
    piProjectSkills: { enabled: true, roots: ['C:/abs', '../up'] }
  }), { taskText: 'x', turns: [{ text: 'x', attachments: [{ path: 'C:/abs/a.png' }] }] });
  const s = r.join('|');
  assert.match(s, /transport 必须为 http/);
  assert.match(s, /piProjectSkills root 必须是 workspace 相对路径/);
  assert.match(s, /附件路径非法/);
});

test('verdict 映射：resultClass 优先；valid-completed（resultClass=null）→ PASS；缺失 → UNKNOWN', () => {
  assert.equal(verdictFromResult({ resultClass: 'PASSED', status: 'valid-completed' }).verdict, 'PASS');
  assert.equal(verdictFromResult({ resultClass: 'FAILED_AGENT', status: 'valid-agent-error' }).verdict, 'FAIL');
  assert.equal(verdictFromResult({ resultClass: 'ERRORED_INFRA', status: 'infra-invalid-auth' }).verdict, 'FAIL');
  assert.equal(verdictFromResult({ resultClass: 'INVALID_TASK', status: 'invalid-task' }).verdict, 'BLOCKED');
  assert.equal(verdictFromResult({ resultClass: null, status: 'valid-completed' }).verdict, 'PASS');
  assert.equal(verdictFromResult({ resultClass: null, status: 'valid-deadline-killed' }).verdict, 'FAIL');
  assert.equal(verdictFromResult({ resultClass: null, status: 'infra-invalid-route' }).verdict, 'FAIL');
  assert.equal(verdictFromResult(null).verdict, 'UNKNOWN');
});

test('报告合成：首行必须是 verdict，且带 status/resultClass/runId/usage 二级证据', () => {
  const r = buildReport({
    verdict: 'PASS', reason: 'resultClass=PASSED',
    result: { status: 'valid-completed', resultClass: 'PASSED', runId: 'run-1', turnsCount: 1, durationMs: 12 },
    usage: { inputTokens: 1, outputTokens: 2 }, body: 'hello', outDir: 'C:/out'
  });
  assert.equal(r.split(/\r?\n/)[0], 'verdict: PASS');
  assert.match(r, /status: valid-completed/);
  assert.match(r, /runId: run-1/);
  assert.match(r, /inputTokens/);
  assert.match(r, /hello/);
});

function writeStub(dir, result, text = 'P1B_OK') {
  const stub = path.join(dir, 'stub-cli.mjs');
  const payload = JSON.stringify(result);
  fs.writeFileSync(stub, `
import fs from 'node:fs';
import path from 'node:path';
const i = process.argv.indexOf('--output-dir');
const out = process.argv[i + 1];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'result.json'), ${JSON.stringify(payload)});
fs.writeFileSync(path.join(out, 'trace.jsonl'), JSON.stringify({ type: 'text', data: { text: ${JSON.stringify(text)}, isFinal: true } }) + '\\n');
fs.writeFileSync(path.join(out, 'usage.json'), JSON.stringify({ normalizedUsage: { inputTokens: 3, outputTokens: 4, costUsd: 0 }, observedTokenTotal: 7, usageStatus: 'complete' }));
`, 'utf8');
  return stub;
}

test('runCindy：spawn 假 CLI（node .mjs），result.json → PASS，报告落盘且正文取 final 文本', async () => {
  const dir = tmpDir();
  const profile = path.join(dir, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify(baseProfile()), 'utf8');
  const stub = writeStub(dir, { status: 'valid-completed', resultClass: null, runId: 'r1', sessionId: 's1', turnsCount: 1, durationMs: 5, timedOut: false });
  const outDir = path.join(dir, 'out');
  const r = await runCindy({ prompt: 'say ok', cwd: dir, ticket: 'T1', logDir: dir, bin: stub, profile, outDir, timeoutMs: 20000 });
  assert.equal(r.raw.verdict, 'PASS');
  assert.equal(r.isError, false);
  assert.match(r.text.split(/\r?\n/)[0], /^verdict: PASS$/);
  assert.equal(fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8').split(/\r?\n/)[0], 'verdict: PASS');
  assert.equal(r.raw.usage.outputTokens, 4);
});

test('runCindy：FAILED_AGENT 抛错（供 router 判 failed），仍保留 result.json/report.txt', async () => {
  const dir = tmpDir();
  const profile = path.join(dir, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify(baseProfile()), 'utf8');
  const stub = writeStub(dir, { status: 'valid-agent-error', resultClass: 'FAILED_AGENT', runId: 'r2', error: 'boom' });
  const outDir = path.join(dir, 'out');
  await assert.rejects(
    () => runCindy({ prompt: 'x', cwd: dir, ticket: 'T2', logDir: dir, bin: stub, profile, outDir, timeoutMs: 20000 }),
    /cindy FAIL/
  );
  assert.match(fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8'), /^verdict: FAIL/);
});

test('runCindy：入口拒收在 spawn 前发生（不产生 result.json）', async () => {
  const dir = tmpDir();
  const profile = path.join(dir, 'bad.json');
  fs.writeFileSync(profile, JSON.stringify(baseProfile({ agentBackend: 'dsh' })), 'utf8');
  const outDir = path.join(dir, 'out');
  await assert.rejects(
    () => runCindy({ prompt: 'x', cwd: dir, ticket: 'T3', logDir: dir, bin: path.join(dir, 'nope.mjs'), profile, outDir }),
    /入口拒收/
  );
  assert.equal(fs.existsSync(path.join(outDir, 'result.json')), false);
});
