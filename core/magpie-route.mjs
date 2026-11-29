// OWNER: FACTORY
// magpie-route.mjs — Agent 席位语义路由（groups 有序名单 + order fallback + rules intent
// + affinity 同会话粘 + applied 默认组 + served 上次使用时间）
//
// 只负责「排顺序」：pane 现查与派发仍走 scheduler-pg / herdr；本文件不 import herdr。
// 配置真源：core/agent-providers.json（禁硬编码席位/pane 标识）。
// 运行时状态：~/.config/router/affinity.json + served.json（可用 dir 注入做单测）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = path.join(HERE, 'agent-providers.json');
export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.config', 'router');
export const FAILURE_DEMOTE_MS = 10 * 60 * 1000;

export function loadConfig(configPath = CONFIG_PATH) {
  const doc = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!Array.isArray(doc.seats) || !doc.seats.length) throw new Error('agent-providers: seats 缺失');
  if (!doc.groups || typeof doc.groups !== 'object') throw new Error('agent-providers: groups 缺失');
  for (const [name, g] of Object.entries(doc.groups)) {
    if (!Array.isArray(g.members) || !g.members.length) throw new Error(`agent-providers: group ${name} members 缺失`);
    if (g.routing !== 'order' && g.routing !== 'tuple') throw new Error(`agent-providers: group ${name} routing 非法`);
  }
  return doc;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function normIntent(intent) {
  if (Array.isArray(intent)) return intent.map(String).join(' ').toLowerCase();
  return String(intent || '').toLowerCase();
}

function matchRule(rules, intentText) {
  for (const rule of rules || []) {
    const keys = Array.isArray(rule.intent) ? rule.intent : [rule.intent];
    if (keys.some(k => k && intentText.includes(String(k).toLowerCase()))) return rule;
  }
  return null;
}

/** 把 tuple 组展开成最终 order 组（规则可指定 use 子组）。 */
function resolveTuple(doc, groupName, intentText, seen = new Set()) {
  const g = doc.groups[groupName];
  if (!g) return null;
  if (g.routing === 'order') return groupName;
  if (seen.has(groupName)) return null;
  seen.add(groupName);
  const hit = matchRule(g.rules, intentText);
  const target = hit && g.members.includes(hit.use) ? hit.use : g.members[0];
  return resolveTuple(doc, target, intentText, seen);
}

/**
 * intent 关键词命中 rules（agent-all 优先决定子组）；无命中→applied 默认；
 * 返回 {group, member_order[], matched_rule, via}。
 */
export function resolveGroup(intent, caller = 'default', { configPath = CONFIG_PATH, doc = null } = {}) {
  const cfg = doc || loadConfig(configPath);
  const intentText = normIntent(intent);
  let groupName = null;
  let via = 'applied';
  let matched = null;

  const routerName = Object.keys(cfg.groups).find(n => cfg.groups[n].routing === 'tuple');
  if (routerName) {
    matched = matchRule(cfg.groups[routerName].rules, intentText);
    if (matched) {
      groupName = matched.use;
      via = 'rule';
    }
  }
  if (!groupName) {
    groupName = (cfg.applied && (cfg.applied[caller] || cfg.applied.default)) || 'agent-auto';
    via = (caller && caller !== 'default' && cfg.applied && cfg.applied[caller]) ? 'caller' : 'default';
  }
  const orderGroup = resolveTuple(cfg, groupName, intentText) || groupName;
  const g = cfg.groups[orderGroup];
  if (!g || g.routing !== 'order') throw new Error(`magpie-route: 无可用 order 组 (${groupName})`);

  const order = g.members.slice();
  const memberRule = matchRule(g.rules, intentText);
  if (memberRule && order.includes(memberRule.use)) {
    order.splice(order.indexOf(memberRule.use), 1);
    order.unshift(memberRule.use);
  }
  return { group: orderGroup, member_order: order, matched_rule: (matched || memberRule || null), via };
}

function statePaths(dir) {
  return {
    affinity: path.join(dir, 'affinity.json'),
    served: path.join(dir, 'served.json')
  };
}

/**
 * route(intent,{session,dir})：同 session 有粘记录且该席在本 group 名单 → 放首位；
 * 近期 markFail 的席降级到末位（保证失败后下次换席）。纯排序，不跳过 guard。
 * 返回 {group, member_order, affinity: {seat}|null, served}。
 */
export function route(intent, { session = null, caller = 'default', dir = DEFAULT_STATE_DIR, configPath = CONFIG_PATH, now = Date.now() } = {}) {
  const resolved = resolveGroup(intent, caller, { configPath });
  const { affinity: ap, served: sp } = statePaths(dir);
  const aff = readJson(ap, {});
  const served = readJson(sp, {});
  const failures = aff.failed || {};
  const order = resolved.member_order.slice();

  const sticky = session && aff.sessions && aff.sessions[session];
  let used = null;
  if (sticky && order.includes(sticky.seat)) {
    order.splice(order.indexOf(sticky.seat), 1);
    order.unshift(sticky.seat);
    used = sticky.seat;
  }
  for (const [seat, ts] of Object.entries(failures)) {
    if (now - Number(ts) < FAILURE_DEMOTE_MS && order.includes(seat)) {
      order.splice(order.indexOf(seat), 1);
      order.push(seat);
    }
  }
  return { ...resolved, member_order: order, affinity: used ? { seat: used, ts: sticky.ts } : null, served };
}

/** 记录赢席：affinity[session] = {group,seat,ts}；served[seat] = iso；清除 fail 标记。 */
export function markWin(session, group, seat, { dir = DEFAULT_STATE_DIR, now = Date.now() } = {}) {
  if (!session || !seat) throw new Error('markWin: session/seat 必填');
  const { affinity: ap, served: sp } = statePaths(dir);
  const aff = readJson(ap, { sessions: {}, failed: {} });
  aff.sessions = aff.sessions || {};
  aff.failed = aff.failed || {};
  aff.sessions[session] = { group, seat, ts: now };
  delete aff.failed[seat];
  writeJson(ap, aff);
  const served = readJson(sp, {});
  served[seat] = new Date(now).toISOString();
  writeJson(sp, served);
  return { session, group, seat, ts: now };
}

/** 记录失败席：served 时间戳更新 + fail 标记（下次路由自动降级）。 */
export function markFail(seat, { dir = DEFAULT_STATE_DIR, now = Date.now() } = {}) {
  if (!seat) throw new Error('markFail: seat 必填');
  const { affinity: ap, served: sp } = statePaths(dir);
  const aff = readJson(ap, { sessions: {}, failed: {} });
  aff.failed = aff.failed || {};
  aff.failed[seat] = now;
  writeJson(ap, aff);
  const served = readJson(sp, {});
  served[seat] = new Date(now).toISOString();
  writeJson(sp, served);
  return { seat, ts: now };
}


// ---------------------------------------------------------------- 真派发闭环（MAG-4）
const execFileAsync = promisify(execFile);
export const BUSY_STATUS = ['working'];

/** `herdr agent list` → JSON（result.agents[]）→ [{agent, status, pane_id}]；非 JSON 返回 [] */
export function parseAgentListJson(stdout) {
  try {
    const doc = JSON.parse(String(stdout || ''));
    const agents = (doc?.result?.agents) || [];
    return agents
      .map(a => ({ agent: String(a.agent || ''), status: String(a.agent_status || 'unknown'), pane_id: a.pane_id || null }))
      .filter(a => a.agent && a.pane_id);
  } catch {
    return [];
  }
}

/**
 * herdr 席位已退役（M1「零 Hermes」解线）：生产路径不再回调外部 herdr 进程。
 * 只有显式开关 ROUTER_HERDR_LEGACY=1 才保留旧的现查行为（仅限一次性排障/历史证据复跑）。
 */
export const HERDR_RETIRED = 'herdr-retired';

export function herdrLegacyEnabled(env = process.env) {
  return String(env.ROUTER_HERDR_LEGACY ?? '') === '1';
}

/** 现查 live 席位（pane_id 每次动态解析，代码内不得出现具体 pane 字面量）。
 *  默认实参的 exec = 真实外部进程：退役后必须先过 legacy 开关，否则拒绝（不静默回落）。 */
export async function listHerdrAgents({ exec = execFileAsync, herdr = 'herdr', cwd = process.cwd(), env = process.env } = {}) {
  const usingDefaultExec = exec === execFileAsync;
  if (usingDefaultExec && !herdrLegacyEnabled(env)) {
    throw new Error(`${HERDR_RETIRED}: herdr 席位已退役，不再现查外部席位；如需一次性排障请显式设置 ROUTER_HERDR_LEGACY=1`);
  }
  const { stdout } = await exec(herdr, ['agent', 'list'], { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return parseAgentListJson(stdout);
}

/** 按 route 顺序选首个非忙席位（working 跳过）；excludeAgents 用于排除自身席 */
export function pickSeat(order, agents, { excludeAgents = [] } = {}) {
  const ex = new Set((excludeAgents || []).map(s => String(s).toLowerCase()));
  for (const seat of order || []) {
    const a = (agents || []).find(x => x.agent === seat);
    if (!a) continue;
    if (BUSY_STATUS.includes(a.status)) continue;
    if (ex.has(String(seat).toLowerCase())) continue;
    return { seat, agent: a };
  }
  return null;
}

/**
 * 真派发闭环：route() 排序 → live 席位解析 → 选席 → （可选）真实 prompt → markWin 落盘 affinity/served
 * mode='probe'：只解析席位 + markWin（不派发）；mode='prompt'：真实 `herdr agent prompt <pane_id> <prompt>`
 * 回包不含 pane_id，只回 pane_id_resolved 标志（禁落盘硬编码）。
 */
export async function dispatchByRoute(intent, prompt, opts = {}) {
  const {
    session = null, caller = 'default', mode = 'probe', dir = DEFAULT_STATE_DIR, configPath = CONFIG_PATH,
    excludeAgents = [], exec = execFileAsync, herdr = 'herdr', cwd = process.cwd(),
    routeFn = route, markWinFn = markWin, listFn = listHerdrAgents
  } = opts;
  const sess = session || 'default';
  const r = routeFn(intent, { session: sess, caller, dir, configPath });
  const order = r.member_order || [];
  // 退役闸：没有注入 exec（= 会真起外部 herdr 进程）且未开 legacy 时，诚实拒绝并说明原因，
  // 不写 affinity、不碰任何席位。排序结果照常回包，便于上游看见「排了但没派」。
  if (exec === execFileAsync && !herdrLegacyEnabled()) {
    return {
      dispatched: false,
      group: r.group,
      order,
      session: sess,
      mode,
      reason: HERDR_RETIRED,
      note: 'herdr 席位已退役（零 Hermes）：写路径不再回落到外部席位；如需一次性排障请显式设置 ROUTER_HERDR_LEGACY=1',
      prompt_sent: false,
      affinity_hit: !!r.affinity
    };
  }
  const agents = await listFn({ exec, herdr, cwd });
  const chosen = pickSeat(order, agents, { excludeAgents });
  if (!chosen) {
    return { dispatched: false, group: r.group, order, session: sess, mode, reason: 'no-idle-seat', agent_status: null };
  }
  let promptSent = false;
  if (mode === 'prompt') {
    await exec(herdr, ['agent', 'prompt', chosen.agent.pane_id, String(prompt ?? '')],
      { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    promptSent = true;
  }
  const w = markWinFn(sess, r.group, chosen.seat, { dir });
  return {
    dispatched: true,
    group: r.group,
    chosen_seat: chosen.seat,
    pane_id_resolved: true,
    agent_status: chosen.agent.status,
    order,
    session: sess,
    mode,
    prompt_sent: promptSent,
    affinity_hit: !!r.affinity,
    served_at: w?.ts ?? null
  };
}
