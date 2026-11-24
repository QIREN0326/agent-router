// B-P1b · cindy-headless 席位适配器（参照 lib/herdr.mjs 结构）
//
// 形态：一次性、不可恢复（CLI 无 resume）：spawn `cindy-headless run`。
// 结果唯一真源：<outDir>/result.json；适配器据此合成 verdict 首行 report.txt，
// 并把 status/resultClass/runId/usage 作为二级证据回传（不只用 verdict）。
// 入口拒收：P1a §四.6 清单，逐项校验；拒收写明原因，不静默降级。
// 长 prompt 走 env CINDY_HEADLESS_TASK（禁超长 argv；WinError 206）。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createThreadWriter } from './thread.mjs';
import { toolPermission } from './policy-gate.mjs';

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const TRUNCATE_AT = 4000;
const BACKENDS = new Set(['claude-code', 'codex', 'pi']);
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

const isExactId = id => typeof id === 'string' && id.trim() !== '' && id !== '*' && id.toLowerCase() !== 'latest';

/** 入口拒收：返回 [] 表示可跑；否则每个元素是一条可读原因。 */
export function cindyRejections(profile, { taskText = '', turns = null } = {}) {
  const reasons = [];
  if (!profile || typeof profile !== 'object') return ['profile 不是对象'];
  if (!BACKENDS.has(profile.agentBackend)) reasons.push(`backend 不支持：${profile.agentBackend}（只允许 claude-code/codex/pi）`);
  const ids = Array.isArray(profile.supportedModelIds) ? profile.supportedModelIds : [];
  if (!ids.length) reasons.push('supportedModelIds 为空');
  if (ids.some(id => !isExactId(id))) reasons.push('supportedModelIds 含 * / latest / 空值（要求精确模型 id）');
  if (!profile.model || !isExactId(profile.model.requestedId)) reasons.push('model.requestedId 为空或非精确 id');
  if (profile.model && ids.length && !ids.includes(profile.model.requestedId)) reasons.push(`requestedId ${profile.model.requestedId} 不在 supportedModelIds 内`);
  if (profile.model?.effort !== undefined && !EFFORTS.has(profile.model.effort)) reasons.push(`effort 非法：${profile.model.effort}`);
  if (profile.agentBackend === 'codex' && profile.model?.maxOutputTokens !== undefined) reasons.push('codex 不支持 model.maxOutputTokens');
  if (profile.agentBackend === 'pi' && !(Number.isInteger(profile.model?.contextLimit) && profile.model.contextLimit > 0)) reasons.push('pi 需要正数 model.contextLimit');
  if (profile.agentBackend === 'pi' && profile.model?.effort === 'ultra') reasons.push('pi 不支持 effort=ultra');
  if (profile.agentBackend === 'claude-code' && profile.permissionMode === 'auto') reasons.push('claude-code 不支持 permissionMode=auto');
  if (profile.agentBackend === 'codex' && ['acceptEdits', 'default'].includes(profile.permissionMode)) reasons.push(`codex 不支持 permissionMode=${profile.permissionMode}`);
  if (profile.agentBackend === 'pi' && profile.permissionMode !== 'bypassPermissions') reasons.push('headless pi 必须 permissionMode=bypassPermissions（无交互审批通道）');
  if (profile.agentBackend !== 'pi' && profile.makerMemory && profile.nativeMemory) reasons.push('makerMemory 与 nativeMemory 对 claude-code/codex 互斥');
  for (const [i, s] of (Array.isArray(profile.mcpServers) ? profile.mcpServers.entries() : [])) {
    if (s?.transport !== 'http') reasons.push(`mcpServers[${i}] transport 必须为 http（headless 只支持 streamable HTTP）`);
  }
  if (profile.piProjectSkills?.enabled) {
    const roots = Array.isArray(profile.piProjectSkills.roots) ? profile.piProjectSkills.roots : [];
    if (!roots.length) reasons.push('piProjectSkills.enabled 但没有 roots');
    for (const r of roots) {
      if (path.isAbsolute(r) || String(r).split(/[\\/]/).includes('..')) reasons.push(`piProjectSkills root 必须是 workspace 相对路径且不得含 ..：${r}`);
    }
  }
  if (profile.permissionMode === 'bypassPermissions'
    && profile.containerSandbox !== true
    && profile.unsafeAllowUnsandboxedBypass !== true
    && process.env.CINDY_HEADLESS_ALLOW_UNSANDBOXED_BYPASS !== '1') {
    reasons.push('bypassPermissions 需要 containerSandbox=true（禁止无沙箱绕过）');
  }
  if (!String(taskText).trim() && !(Array.isArray(turns) && turns.length)) reasons.push('task 为空且没有 CINDY_HEADLESS_TASK / turns-file');
  if (turns !== null) {
    if (!Array.isArray(turns) || !turns.length) reasons.push('turns-file 必须是非空数组');
    else {
      for (const [i, turn] of turns.entries()) {
        if (typeof turn === 'string') { if (!turn.trim()) reasons.push(`turns[${i}] 文本为空`); continue; }
        if (!turn || typeof turn !== 'object' || !String(turn.text ?? '').trim()) { reasons.push(`turns[${i}] 缺少 text`); continue; }
        for (const a of (turn.attachments ?? [])) {
          const p = String(a?.path ?? a ?? '');
          if (path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) reasons.push(`turns[${i}] 附件路径非法（需 workspace 相对）：${p}`);
        }
      }
    }
  }
  return [...new Set(reasons)];
}

/**
 * verdict 映射（唯一真源 result.json）：
 *  - resultClass 优先：PASSED/FAILED_AGENT/ERRORED_INFRA/INVALID_TASK
 *  - resultClass 为空时按 status 兜底（实测 valid-completed 的 resultClass 为 null，
 *    因为 CLI 的 standardResult 在 reward=null 时返回 null）
 *  - result.json 缺失/不可解析 → UNKNOWN
 */
export function verdictFromResult(result) {
  if (!result || typeof result !== 'object') return { verdict: 'UNKNOWN', reason: 'result.json 缺失或不可解析' };
  const rc = result.resultClass;
  if (rc === 'PASSED') return { verdict: 'PASS', reason: 'resultClass=PASSED' };
  if (rc === 'FAILED_AGENT') return { verdict: 'FAIL', reason: 'resultClass=FAILED_AGENT' };
  if (rc === 'ERRORED_INFRA') return { verdict: 'FAIL', reason: 'resultClass=ERRORED_INFRA' };
  if (rc === 'INVALID_TASK') return { verdict: 'BLOCKED', reason: 'resultClass=INVALID_TASK' };
  const status = String(result.status ?? '');
  if (status === 'valid-completed') return { verdict: 'PASS', reason: 'status=valid-completed（resultClass 为空）' };
  if (status === 'valid-agent-error' || status === 'valid-deadline-killed') return { verdict: 'FAIL', reason: `status=${status}` };
  if (status.includes('invalid-task')) return { verdict: 'BLOCKED', reason: `status=${status}` };
  if (status.startsWith('infra-')) return { verdict: 'FAIL', reason: `status=${status}` };
  return { verdict: 'UNKNOWN', reason: `status=${status || '(空)'} resultClass=${rc ?? '(空)'}` };
}

/** 从 trace.jsonl 取最后一段 final 文本（只作报告正文，不参与 verdict） */
export function lastFinalText(tracePath) {
  try {
    let last = '';
    for (const line of fs.readFileSync(tracePath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev?.type === 'text' && ev?.data?.text && (ev.data.isFinal || ev.data.isFullText)) last = String(ev.data.text);
      } catch { /* 跳过坏行 */ }
    }
    return last;
  } catch {
    return '';
  }
}

export function buildReport({ verdict, reason, result = {}, usage = null, body = '', outDir = '' }) {
  const lines = [
    `verdict: ${verdict}`,
    '',
    `status: ${result.status ?? '(未知)'}`,
    `resultClass: ${result.resultClass ?? '(null)'}  (${reason})`,
    `runId: ${result.runId ?? '(未知)'}`,
    `sessionId: ${result.sessionId ?? '(未知)'}`,
    `turns: ${result.turnsCount ?? '?'}  durationMs: ${result.durationMs ?? '?'}  timedOut: ${result.timedOut ?? '?'}`,
    `usage: ${usage ? JSON.stringify(usage.summary ?? usage) : '(无 usage.json)'}`,
    `result.json: ${path.join(outDir, 'result.json')}`,
    `trace: ${path.join(outDir, 'trace.jsonl')}`
  ];
  if (result.error || result.terminalError) lines.push(`error: ${result.error || JSON.stringify(result.terminalError)}`);
  if (body) lines.push('', '--- agent output ---', body);
  return lines.join('\n');
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const n = usage.normalizedUsage || {};
  return {
    inputTokens: n.inputTokens ?? null,
    outputTokens: n.outputTokens ?? null,
    cacheReadTokens: n.cacheReadTokens ?? null,
    costUsd: n.costUsd ?? null,
    observedTokenTotal: usage.observedTokenTotal ?? null,
    usageStatus: usage.usageStatus ?? null
  };
}

/**
 * 跑一次 cindy-headless。opts 与其它 runner 对齐：
 * { prompt, cwd, agentName, threadPath, onText, timeoutMs, ticket, logDir, dataFile }
 * 返回 { sessionId, text, raw, isError }；非 PASS 抛错（router 的 harvest 以 error 判 failed）。
 */
export async function runCindy(opts = {}) {
  const {
    prompt, cwd = process.cwd(), agentName = 'cindy', ticket = null,
    threadPath, onText = () => {}, logDir = process.cwd(), timeoutMs = 0
  } = opts;
  const thread = threadPath ? createThreadWriter(threadPath) : null;
  const bin = opts.bin || process.env.ROUTER_CINDY_BIN || 'cindy-headless';
  const profilePath = opts.profile || process.env.ROUTER_CINDY_PROFILE;
  const outDir = path.resolve(opts.outDir || path.join(logDir, 'cindy', `${String(ticket || agentName).replace(/[^\w.-]/g, '_')}-${Date.now()}`));
  fs.mkdirSync(outDir, { recursive: true });

  const fail = (msg, extra = {}) => {
    const e = new Error(msg);
    e.cindy = extra;
    thread?.add('result', { text: msg, isError: true });
    throw e;
  };

  if (!profilePath) fail('cindy 缺少 profile（ROUTER_CINDY_PROFILE）');
  if (!fs.existsSync(profilePath)) fail(`cindy profile 不存在：${profilePath}`);
  let profile;
  try { profile = JSON.parse(fs.readFileSync(profilePath, 'utf8')); } catch (e) { fail(`cindy profile 不是合法 JSON：${e.message}`); }

  // P1a §四.6 入口拒收（含 task 为空 / bypass 无沙箱）
  const reasons = cindyRejections(profile, { taskText: prompt });
  if (reasons.length) fail(`cindy 入口拒收：${reasons.join('；')}`, { reasons });

  // 权限闸：spawn 前走 toolPermission('cindy')（审计落 router_perm_audit.log）
  const perm = toolPermission('cindy');

  // 任务与 spec：长文本只走 env（禁超长 argv）
  if (!String(prompt || '').trim()) fail('cindy task 为空');
  fs.writeFileSync(path.join(outDir, 'task.txt'), prompt, 'utf8');
  fs.writeFileSync(path.join(outDir, 'spec.json'), JSON.stringify({
    goal: prompt,
    workingDir: path.resolve(cwd),
    backend: profile.agentBackend,
    model: profile.model?.requestedId,
    permissionMode: profile.permissionMode,
    gate: { policy: process.env.ROUTER_PERMISSION_MODE || 'gate', toolPermission: perm },
    timeoutMs: timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
    outDir
  }, null, 2), 'utf8');

  const cli = bin;
  const isJs = /\.(c|m)?js$/i.test(cli);
  const cmd = isJs ? (opts.node || process.env.ROUTER_CINDY_NODE || process.execPath) : cli;
  const argv = [
    ...(isJs ? [cli] : []),
    'run',
    '--profile', path.resolve(profilePath),
    '--working-dir', path.resolve(cwd),
    '--output-dir', outDir,
    '--timeout-owner', 'external'
  ];
  const env = { ...process.env, CINDY_HEADLESS_TASK: prompt, CINDY_HEADLESS_STATE_DIR: path.join(outDir, 'state') };
  delete env.CINDY_HEADLESS_ALLOW_UNSANDBOXED_BYPASS; // 正式跑禁绕过（profile 校验已兜底）
  const deadline = Date.now() + (timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);

  const stdoutPath = path.join(outDir, 'stdout.log');
  const stderrPath = path.join(outDir, 'stderr.log');
  const outFd = fs.openSync(stdoutPath, 'w');
  const errFd = fs.openSync(stderrPath, 'w');
  let child;
  try {
    child = spawn(cmd, argv, { cwd, env, windowsHide: true, stdio: ['ignore', outFd, errFd] });
  } catch (e) {
    fs.closeSync(outFd); fs.closeSync(errFd);
    fail(`cindy spawn 失败（${cmd}）：${e.message}`);
  }
  let exited = false;
  let exitInfo = null;
  let resolveExit;
  const exitOnce = new Promise(resolve => { resolveExit = resolve; });
  child.on('exit', (code, signal) => { exited = true; exitInfo = { code, signal }; resolveExit(); });
  child.on('error', e => { exited = true; exitInfo = { code: null, signal: null, error: e.message }; resolveExit(); });

  const resultPath = path.join(outDir, 'result.json');
  let timedOut = false;
  let result = null;
  while (!result) {
    if (fs.existsSync(resultPath)) {
      result = readJsonSafe(resultPath);
      if (result) break;
    }
    if (exited) break;
    if (Date.now() >= deadline) { timedOut = true; killTree(child); break; }
    await sleep(500);
  }
  // 等进程收尾（最多 10s），确保 result.json/trace 全部落盘
  await Promise.race([exitOnce, sleep(10000)]);
  if (!exited) killTree(child);
  try { fs.closeSync(outFd); fs.closeSync(errFd); } catch { /* already closed */ }
  if (!result) result = readJsonSafe(resultPath);

  const stderrTail = (() => { try { return fs.readFileSync(stderrPath, 'utf8').slice(-2000); } catch { return ''; } })();
  const { verdict, reason } = verdictFromResult(result);
  const usageRaw = readJsonSafe(path.join(outDir, 'usage.json'));
  const usage = usageRaw ? summarizeUsage(usageRaw) : null;
  // 终态文本可能比 result.json 晚一瞬落盘：短暂重试，避免报告正文为空
  let body = lastFinalText(path.join(outDir, 'trace.jsonl'));
  for (let i = 0; i < 3 && !body; i++) { await sleep(300); body = lastFinalText(path.join(outDir, 'trace.jsonl')); }
  const report = buildReport({ verdict, reason, result: result || {}, usage, body, outDir });
  fs.writeFileSync(path.join(outDir, 'report.txt'), report, 'utf8');

  if (timedOut) {
    fail(`cindy 超时（${Math.round((timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS) / 1000)}s）：${outDir}`, { outDir, verdict, resultPath });
  }
  if (!result) {
    fail(`cindy 未产出 result.json：${resultPath}${exitInfo ? `（exit=${exitInfo.code} signal=${exitInfo.signal}）` : ''}\n${stderrTail}`, { outDir, verdict: 'UNKNOWN', resultPath });
  }

  const text = report.length > TRUNCATE_AT ? `${report.slice(0, TRUNCATE_AT)}\n…（报告已截断，完整内容见 ${path.join(outDir, 'report.txt')}）` : report;
  const raw = {
    verdict, reason,
    status: result.status ?? null,
    resultClass: result.resultClass ?? null,
    runId: result.runId ?? null,
    sessionId: result.sessionId ?? null,
    durationMs: result.durationMs ?? null,
    turnsCount: result.turnsCount ?? null,
    usage,
    outDir,
    resultPath,
    reportPath: path.join(outDir, 'report.txt'),
    exit: exitInfo,
    gate: { policy: process.env.ROUTER_PERMISSION_MODE || 'gate', toolPermission: perm }
  };
  onText(text);
  thread?.add('assistant', { text });
  thread?.add('result', { text, isError: verdict !== 'PASS', meta: raw });
  if (verdict !== 'PASS') {
    const e = new Error(`cindy ${verdict}：${reason}（status=${result.status ?? '?'}，${outDir}）`);
    e.cindy = raw;
    throw e;
  }
  return { sessionId: result.runId || result.sessionId || outDir, text, raw, isError: false };
}
