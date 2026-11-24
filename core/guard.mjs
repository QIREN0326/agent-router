// Phase4 · 防护三守卫（默认开启；ROUTER_GUARD=off 可整体旁路）：
//   a) 熔断三参数：rounds / stalls / resets（阈值只走 env，不写死）
//   b) 三层树深度上限：Router → Coordinator → Worker；depth=3 叶子禁再 spawn
//   c) 越权/幽灵 Agent 白名单：默认拒绝未知 agent
// 纯函数优先，便于单测；每次判定追加审计到 cache/lv3_work/router_guard_audit.log。
import fs from 'node:fs';
import path from 'node:path';

export const AUDIT_FILE = 'D:/HermesData/cache/lv3_work/router_guard_audit.log';

// K2 常量来源：研究报告设计经验值（非厂商默认）。仅作缺省，运行时可被 env 覆盖。
export const DEFAULT_MAX_ROUNDS = 40; // env ROUTER_MAX_ROUNDS
export const DEFAULT_MAX_STALL = 5;   // env ROUTER_MAX_STALL
export const DEFAULT_MAX_RESET = 3;   // env ROUTER_MAX_RESET
export const DEFAULT_MAX_DEPTH = 3;   // 结构上限：Router → Coordinator → Worker

// 最小内置白名单（三类角色）；herdr 席位经 extra / env 动态注入
export const DEFAULT_ALLOWLIST = Object.freeze(['router', 'coordinator', 'worker']);

const envNum = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** 总开关：默认开；ROUTER_GUARD=off 时三守卫全部放行 */
export function guardEnabled() {
  return String(process.env.ROUTER_GUARD || 'on').trim().toLowerCase() !== 'off';
}

export function thresholds() {
  return {
    maxRounds: envNum('ROUTER_MAX_ROUNDS', DEFAULT_MAX_ROUNDS),
    maxStall: envNum('ROUTER_MAX_STALL', DEFAULT_MAX_STALL),
    maxReset: envNum('ROUTER_MAX_RESET', DEFAULT_MAX_RESET),
    maxDepth: envNum('ROUTER_MAX_DEPTH', DEFAULT_MAX_DEPTH)
  };
}

function audit(ticket, counts, decision) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE,
      `${new Date().toISOString()} | ${ticket ?? '-'} | ${counts.rounds}/${counts.stalls}/${counts.resets} | ${decision}\n`);
  } catch { /* 审计失败不得阻断派发 */ }
}

/**
 * a) 熔断：任一参数超阈值 → 返回可读 halt 原因；未超 → null。
 * 边界值（等于阈值）不算超限。
 */
export function shouldHalt({ rounds = 0, stalls = 0, resets = 0, ticket = null, audit: doAudit = true } = {}) {
  if (!guardEnabled()) return null;
  const t = thresholds();
  const counts = { rounds: Number(rounds) || 0, stalls: Number(stalls) || 0, resets: Number(resets) || 0 };
  const reasons = [];
  if (counts.rounds > t.maxRounds) reasons.push(`rounds ${counts.rounds} > ${t.maxRounds}`);
  if (counts.stalls > t.maxStall) reasons.push(`stalls ${counts.stalls} > ${t.maxStall}`);
  if (counts.resets > t.maxReset) reasons.push(`resets ${counts.resets} > ${t.maxReset}`);
  const decision = reasons.length ? `HALT(${reasons.join('; ')})` : 'ALLOW';
  if (doAudit) audit(ticket, counts, decision);
  return reasons.length ? `熔断守卫：${reasons.join('; ')}（阈值 rounds=${t.maxRounds}/stalls=${t.maxStall}/resets=${t.maxReset}）` : null;
}

/**
 * b) 深度：chain = 派发链（如 ['router','coordinator','worker']）。
 * - 校验当前链：depth > maxDepth 拒绝；depth == maxDepth 允许（叶子本身存在）
 * - spawning=true（本次要再派一层）：depth >= maxDepth 拒绝（叶子禁 spawn）
 * 返回 { ok, depth, guard, error }。
 */
export function checkDepth(chain, { spawning = false, maxDepth = null, ticket = null } = {}) {
  const limit = Number(maxDepth) || thresholds().maxDepth;
  if (!guardEnabled()) return { ok: true, depth: Array.isArray(chain) ? chain.length : 0, bypassed: true };
  if (!Array.isArray(chain) || chain.length === 0) {
    return { ok: false, guard: 'depth', depth: 0, error: '深度守卫：chain 必须是非空数组（如 [router, coordinator, worker]）' };
  }
  const depth = chain.length;
  if (spawning && depth >= limit) {
    return { ok: false, guard: 'depth', depth, error: `深度守卫：depth=${depth} 已是叶子（上限 ${limit}），禁止再 spawn；链=${chain.join('→')}` };
  }
  if (depth > limit) {
    return { ok: false, guard: 'depth', depth, error: `深度守卫：链长 ${depth} 超过上限 ${limit}；链=${chain.join('→')}` };
  }
  return { ok: true, depth };
}

function normalizeList(list) {
  return (Array.isArray(list) ? list : String(list || '').split(','))
    .map(s => String(s).trim().toLowerCase())
    .filter(Boolean);
}

/**
 * c) 白名单：env ROUTER_AGENT_ALLOWLIST（逗号分隔）优先，否则最小内置集 + extra（herdr 席位）。
 * 未知名 → false + 审计拒绝行。
 */
export function isAllowed(agentId, { allowlist = null, extra = [], ticket = null, audit: doAudit = true } = {}) {
  if (!guardEnabled()) return true;
  const envList = process.env.ROUTER_AGENT_ALLOWLIST;
  const base = allowlist ? normalizeList(allowlist)
    : envList && envList.trim() ? normalizeList(envList)
      : normalizeList(DEFAULT_ALLOWLIST);
  const allowed = new Set([...base, ...normalizeList(extra)]);
  const id = String(agentId || '').trim().toLowerCase();
  const ok = !!id && allowed.has(id);
  if (!ok && doAudit) {
    audit(ticket, { rounds: 0, stalls: 0, resets: 0 }, `DENY-ALLOWLIST(${id || 'empty'}; allowed=${[...allowed].join(',')})`);
  }
  return ok;
}

/**
 * 派发前综合判定（供 scheduler-pg 接线）：白名单 → 熔断 → 深度。
 * 返回 { ok, guard?, error? }；ok=false 时 error 必为可读原因。
 */
export function checkDispatch({ task = {}, agentId = null, round = 0, counts = null, chain = null, allowlist = null, extra = [] } = {}) {
  if (!guardEnabled()) return { ok: true, bypassed: true };
  const agent = agentId || task.assignee;
  if (!isAllowed(agent, { allowlist, extra, ticket: task.id })) {
    return { ok: false, guard: 'allowlist', error: `白名单守卫：agent "${agent}" 不在允许名单（env ROUTER_AGENT_ALLOWLIST 或内置最小集）` };
  }
  const c = counts || { rounds: round, stalls: task.stalls || 0, resets: task.resets || 0 };
  const halt = shouldHalt({ ...c, ticket: task.id });
  if (halt) return { ok: false, guard: 'halt', error: halt };
  const link = chain || task.chain || ['router', agent];
  const depth = checkDepth(link, { spawning: true, ticket: task.id });
  if (!depth.ok) return { ok: false, guard: 'depth', error: depth.error };
  return { ok: true, depth: depth.depth };
}
