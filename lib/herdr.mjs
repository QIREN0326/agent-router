// herdr 适配器（Phase1b 骨架 → B-P0a 接线）：把子代理执行从「本机 CLI spawn 收 stdout」
// 换成「Herdr 持 pane：admit（单写者门 + pane 租约）→ prompt → 轮询 → 磁盘结果文件收割」。
//
// B-P0a 起由 router.mjs 的 RUNNERS.herdr 调用；真实模式仍要求 HERDR_LIVE=1。
// 判据纪律：agent_status 常态误报，只认「结果文件出现 + 首行 verdict」；
// pane_id 每次现查（herdr agent list），代码内不得出现具体席位字面量。
// 外部命令一律 execFile + 参数数组，禁 shell 拼接。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createThreadWriter } from './thread.mjs';
import { permissionArgs } from './policy-gate.mjs';
import {
  acquirePaneLease,
  appendAudit,
  readOccupant,
  releasePaneLease
} from '../core/pane-lease.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_S = 600;
const DEFAULT_POLL_MS = 5000;
const TRUNCATE_AT = 4000;
const MOCK_REPORT = [
  'verdict: PASS',
  '',
  '# herdr mock report',
  'HERDR_MOCK=1：未调用任何外部命令，未触碰任何真实席位。',
  '用途：单测/联调时验证适配器形状。',
  ''
].join('\n');

/** 结果文件首行解析：verdict: PASS|FAIL|BLOCKED（大小写不敏感，容忍前后空白） */
export function parseReport(text) {
  const raw = String(text ?? '');
  const firstLine = raw.split(/\r?\n/).find(line => line.trim() !== '') || '';
  const m = firstLine.match(/^verdict:\s*(PASS|FAIL|BLOCKED)\s*$/i);
  return { verdict: m ? m[1].toUpperCase() : 'UNKNOWN', firstLine: firstLine.trim(), body: raw };
}

/** 收割：读首行 verdict + 正文；超 4000 字符截断，并回传全文绝对路径 */
export function harvestReport(filePath) {
  const fullPath = path.resolve(filePath);
  const text = fs.readFileSync(fullPath, 'utf8');
  const { verdict, body } = parseReport(text);
  const truncated = body.length > TRUNCATE_AT;
  return {
    verdict,
    text: truncated ? body.slice(0, TRUNCATE_AT) : body,
    truncated,
    fullPath
  };
}

/** 参数组装（纯函数，单测可验；真模式派发/查询共用） */
export function herdrArgs(kind, paneId, text = null) {
  const base = ['agent', kind, paneId];
  return kind === 'prompt' ? [...base, String(text ?? '')] : base;
}

/** 从 `herdr agent list` 的输出里提取 pane。
 *  新版 herdr（>=0.9）返回 JSON：{"id":"cli:agent:list","result":{"agents":[...]}}；
 *  旧版/测试仍可能是逐行文本（pane_id 形如 <session>:p<alnum>）。两种都支持。 */
export function parseAgentList(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  try {
    const doc = JSON.parse(text);
    const arr = Array.isArray(doc) ? doc : doc?.result?.agents || doc?.agents;
    if (Array.isArray(arr)) {
      return arr
        .filter(a => a && a.pane_id)
        .map(a => ({
          paneId: a.pane_id,
          line: a.terminal_title_stripped || a.terminal_title || a.agent || a.pane_id,
          agent: a.agent || null,
          agentStatus: a.agent_status || null,
          focused: !!a.focused,
          cwd: a.cwd || null,
          raw: a
        }));
    }
  } catch { /* 非 JSON：按旧文本格式解析 */ }
  const panes = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/(?:^|\s)([A-Za-z0-9_.-]+:p[A-Za-z0-9]+)(?=\s|$)/);
    if (m) panes.push({ paneId: m[1], line: line.trim(), agent: null, agentStatus: null, focused: false, cwd: null, raw: null });
  }
  return panes;
}

/** 现查 pane：支持精确 pane_id / agent 名 / 标题片段；单席位时可省略 target。
 *  查询失败或歧义即抛错（不猜）。 */
export async function resolvePane({ exec, herdr, cwd, target }) {
  let stdout;
  try {
    ({ stdout } = await exec(herdr, ['agent', 'list'], { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }));
  } catch (e) {
    throw new Error(`herdr 席位查询失败（agent list）：${e?.message || e}`);
  }
  const panes = parseAgentList(stdout);
  if (!panes.length) throw new Error('herdr 席位查询无结果（agent list 未返回任何 pane_id）');
  const want = String(target || '').trim();
  const low = want.toLowerCase();
  if (want) {
    const exact = panes.find(p => p.paneId === want);
    if (exact) return exact;
    const byAgent = panes.filter(p => String(p.agent || '').toLowerCase() === low);
    if (byAgent.length === 1) return byAgent[0];
    if (byAgent.length > 1) {
      throw new Error(`herdr 席位歧义：agent="${target}" 命中 ${byAgent.length} 个（${byAgent.map(p => p.paneId).join(', ')}）；请用精确 pane_id 或标题片段`);
    }
    const matched = panes.filter(p => p.line.toLowerCase().includes(low));
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) {
      throw new Error(`herdr 席位歧义：target="${target}" 命中 ${matched.length} 个（${matched.map(p => p.paneId).join(', ')}）`);
    }
    throw new Error(`未找到匹配席位 target="${target}"；在册 pane：${panes.map(p => p.paneId).join(', ')}`);
  }
  if (panes.length === 1) return panes[0];
  throw new Error(`herdr 未指定席位（target 为空），在册 ${panes.length} 个 pane：${panes.map(p => p.paneId).join(', ')}`);
}

/**
 * 单写者门：拒收「他方正在使用」的 pane。
 * 判据优先级（简单可靠优先）：
 *   1) 约定占用标记（<lockDir>/<pane>.occupant.json，owner != 'router'）
 *   2) agent_status === 'working'（该 pane 有一轮在跑）
 *   3) focused === true 且未显式 allowFocused（人正在看/可能正在输入）
 * 所有拒绝都写审计；这是「不做双写者」的闸，不是安全边界。
 */
export function paneWriteGate({ pane, allowFocused = false, env = process.env } = {}) {
  if (!pane?.paneId) return { ok: false, reason: 'no-pane', error: '没有可写 pane' };
  const occ = readOccupant(pane.paneId, env);
  if (occ && occ.owner && occ.owner !== 'router') {
    return { ok: false, reason: 'foreign-occupant', detail: occ, error: `pane ${pane.paneId} 被他方占用（${occ.owner}${occ.note ? `：${occ.note}` : ''}）` };
  }
  if (pane.agentStatus === 'working') {
    return { ok: false, reason: 'agent-working', detail: { agentStatus: pane.agentStatus }, error: `pane ${pane.paneId} 正在工作（agent_status=working）` };
  }
  if (pane.focused && !allowFocused) {
    return { ok: false, reason: 'pane-focused', detail: { focused: true }, error: `pane ${pane.paneId} 当前被聚焦（人可能在用）；确需写入请用 ROUTER_HERDR_ALLOW_FOCUSED=1` };
  }
  return { ok: true, pane };
}

/**
 * 派发准入：解析 pane → 单写者门 → 取 pane 租约。
 * 必须在任何 pane 写入（prompt/send-keys）之前调用；失败时不得触碰 pane。
 * 返回 { ok:true, pane, lease } 或 { ok:false, error, gate? }。
 */
export async function admitHerdrTask({
  target,
  allowFocused = false,
  ticket = null,
  ttlMs,
  env = process.env,
  execFileImpl = null,
  herdrExe = 'herdr',
  cwd = process.cwd()
} = {}) {
  const exec = execFileImpl || execFileAsync;
  let pane;
  try {
    pane = await resolvePane({ exec, herdr: herdrExe, cwd, target });
  } catch (e) {
    appendAudit({ event: 'admit:rejected', reason: 'resolve-failed', target, ticket, error: e?.message || String(e) }, env);
    return { ok: false, reason: 'resolve-failed', error: e.message };
  }
  const gate = paneWriteGate({ pane, allowFocused, env });
  if (!gate.ok) {
    appendAudit({ event: 'admit:rejected', reason: gate.reason, paneId: pane.paneId, target, ticket, detail: gate.detail || null }, env);
    return { ok: false, reason: gate.reason, gate, pane, error: gate.error };
  }
  const got = acquirePaneLease({ paneId: pane.paneId, owner: 'router', ticket, ttlMs, env });
  if (!got.ok) {
    appendAudit({ event: 'admit:rejected', reason: got.reason, paneId: pane.paneId, target, ticket, holder: got.holder || null }, env);
    return { ok: false, reason: got.reason, holder: got.holder, pane, error: got.error };
  }
  appendAudit({ event: 'admit:granted', paneId: pane.paneId, target, ticket, agent: pane.agent, agentStatus: pane.agentStatus }, env);
  return { ok: true, pane, lease: got.lease };
}

function timeoutMsFrom(opts) {
  if (opts.timeoutMs > 0) return opts.timeoutMs;
  const sec = Number(process.env.HERDR_TIMEOUT_S);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : DEFAULT_TIMEOUT_S * 1000;
}

function pollMs() {
  const ms = Number(process.env.HERDR_POLL_MS);
  return Number.isFinite(ms) && ms >= 10 ? ms : DEFAULT_POLL_MS;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run one herdr-held session.
 * opts: { prompt, cwd, agentName, paneHint, resultFile, timeoutMs, onText, threadPath, execFileImpl, herdrExe }
 * Returns { sessionId, text, raw, isError }（对齐上游 adapter 形状）。
 */
export async function runHerdr(opts = {}) {
  const {
    prompt, cwd = process.cwd(), agentName = 'subagent', paneHint,
    threadPath, onText = () => {},
    allowFocused = false
  } = opts;
  const thread = threadPath ? createThreadWriter(threadPath) : null;

  // mock 分支必须先走：HERDR_LIVE=1 才进真模式；默认（未设）与 HERDR_MOCK=1 均为 mock。
  // 不查席、不派发、不轮询、不触碰任何真实进程。
  const live = String(process.env.HERDR_LIVE || '') === '1';
  if (!live || String(process.env.HERDR_MOCK || '') === '1') {
    thread?.add('assistant', { text: MOCK_REPORT });
    thread?.add('result', { text: MOCK_REPORT, isError: false });
    onText(MOCK_REPORT);
    return { sessionId: 'herdr-mock', text: MOCK_REPORT, raw: { mock: true }, isError: false };
  }
  // 权限面统一：herdr 无 argv 权限旗标，调用一次 gate 仅落审计（全席位 gate 命中各一条）
  permissionArgs('herdr');

  const exec = opts.execFileImpl || execFileAsync;
  const herdr = opts.herdrExe || 'herdr';
  const resultFile = opts.resultFile || process.env.HERDR_RESULT_FILE;
  if (!resultFile) {
    throw new Error('herdr 适配器缺少 resultFile（真实模式必须显式指定磁盘结果文件路径）');
  }

  // 准入：优先用 router 已完成的 admission（pane + lease），否则在此自行 gate + 取租约。
  let pane = opts.pane || null;
  let lease = opts.lease || null;
  let ownLease = false;
  if (!pane) {
    const admitted = await admitHerdrTask({
      target: paneHint || agentName,
      allowFocused,
      ticket: opts.ticket || null,
      execFileImpl: exec,
      herdrExe: herdr,
      cwd
    });
    if (!admitted.ok) {
      const msg = `herdr 派发被拒（pane 准入）：${admitted.error}`;
      thread?.add('result', { text: msg, isError: true });
      throw new Error(msg);
    }
    pane = admitted.pane;
    lease = admitted.lease;
    ownLease = true;
  } else if (!lease) {
    const gate = paneWriteGate({ pane, allowFocused });
    if (!gate.ok) {
      const msg = `herdr 派发被拒（单写者门）：${gate.error}`;
      thread?.add('result', { text: msg, isError: true });
      throw new Error(msg);
    }
    const got = acquirePaneLease({ paneId: pane.paneId, owner: 'router', ticket: opts.ticket || null });
    if (!got.ok) {
      const msg = `herdr 派发被拒（pane 租约）：${got.error}`;
      thread?.add('result', { text: msg, isError: true });
      throw new Error(msg);
    }
    lease = got.lease;
    ownLease = true;
  }

  try {
    return await dispatchAndHarvest({ exec, herdr, pane, prompt, cwd, resultFile, opts, thread, onText });
  } finally {
    if (ownLease && lease) releasePaneLease(lease);
  }
}

/** 派发 + 轮询 + 收割（租约由调用方保证；本函数不取/不放租约） */
async function dispatchAndHarvest({ exec, herdr, pane, prompt, cwd, resultFile, opts, thread, onText }) {

  // 派发：两次机会；两败即返回失败并标注换席建议（不自行换席）
  let lastDispatchError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await exec(herdr, herdrArgs('prompt', pane.paneId, prompt), { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      lastDispatchError = null;
      break;
    } catch (e) {
      lastDispatchError = e;
      if (attempt === 1) await sleep(Math.min(pollMs(), 1000));
    }
  }
  if (lastDispatchError) {
    const msg = `herdr 派发两次失败（pane=${pane.paneId}）：${lastDispatchError?.message || lastDispatchError}；建议换席（本适配器不自行换席）`;
    thread?.add('result', { text: msg, isError: true });
    throw new Error(msg);
  }

  const deadline = Date.now() + timeoutMsFrom(opts);
  const every = pollMs();
  let lastStatus = '';

  while (Date.now() < deadline) {
    // 判据只看磁盘：结果文件存在且首行给出三态之一
    try {
      if (fs.existsSync(resultFile)) {
        const harvested = harvestReport(resultFile);
        if (harvested.verdict !== 'UNKNOWN') {
          const isError = harvested.verdict !== 'PASS';
          thread?.add('result', { text: harvested.text, isError });
          onText(harvested.text);
          return {
            sessionId: pane.paneId,
            text: harvested.text,
            raw: { verdict: harvested.verdict, fullPath: harvested.fullPath, truncated: harvested.truncated },
            isError
          };
        }
      }
    } catch { /* 文件正被写入/瞬态读失败：下一轮再试 */ }

    // agent get 仅作诊断，不作终态判据
    try {
      const got = await exec(herdr, herdrArgs('get', pane.paneId), { cwd, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
      lastStatus = String(got.stdout || '').trim().slice(0, 200);
    } catch (e) {
      lastStatus = `get-error: ${e?.message || e}`;
    }

    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(every, left));
  }

  const msg = `herdr 轮询超时（pane=${pane.paneId}，${Math.round(timeoutMsFrom(opts) / 1000)}s）：结果文件未出现或首行无 verdict（${resultFile}）；最后 get=${lastStatus || '(空)'}`;
  thread?.add('result', { text: msg, isError: true });
  throw new Error(msg);
}
