// OWNER: FACTORY
// S1 注册表 v2：provider/seat 行 = {kind, command, capability_flags[], healthcheck, fallback_order}
// 数据来源：core/agent-providers.json（席位/组）。
//
// M1 变更（零 Hermes 铁律）：席位 kind 从 `herdr-pane` 改为 `local-cli`——本地直调，不再经外部 herdr 席位，
// 本文件也不再 import lib/herdr.mjs（不现查 pane、不缓存 pane）。健康度只认**注入的可用性集合**，
// 本模块自己绝不发起外部探测（探测责任在调用方，且必须显式传入）。
// 只做「席位解析 + fallback 映射」；派发仍由 router.mjs / scheduler 负责。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SEATS_CONFIG_PATH = path.join(HERE, 'agent-providers.json');

// 本地五席（与 core/agent-providers.json 的 seats 对齐）。kind=local-cli：命令模板只作审计展示，
// 真派发走 router.mjs 的 RUNNERS（本地 CLI spawn），无 pane 解析、无外部席位租约。
export const REGISTRY_V2 = Object.freeze({
  version: 3,
  seats: {
    opencode: {
      kind: 'local-cli',
      command: 'opencode run <prompt>',
      capability_flags: ['code', 'ui', 'tools', 'long-run'],
      healthcheck: { kind: 'local-cli', bin: 'opencode' },
      fallback_order: ['kilo', 'cline', 'omp']
    },
    kilo: {
      kind: 'local-cli',
      command: 'kilo run <prompt>',
      capability_flags: ['code', 'refactor', 'tools'],
      healthcheck: { kind: 'local-cli', bin: 'kilo' },
      fallback_order: ['opencode', 'cline']
    },
    omp: {
      kind: 'local-cli',
      command: 'omp run <prompt>',
      capability_flags: ['code', 'review', 'tools'],
      healthcheck: { kind: 'local-cli', bin: 'omp' },
      fallback_order: ['opencode', 'cline']
    },
    cline: {
      kind: 'local-cli',
      command: 'cline run <prompt>',
      capability_flags: ['review', 'code', 'tools'],
      healthcheck: { kind: 'local-cli', bin: 'cline' },
      fallback_order: ['kilo', 'opencode']
    },
    pi: {
      kind: 'local-cli',
      command: 'pi run <prompt>',
      capability_flags: ['quick', 'summary', 'chat'],
      healthcheck: { kind: 'local-cli', bin: 'pi' },
      fallback_order: ['omp', 'opencode']
    }
  }
});

// 13 行战略路由：5 行本地可落（enabled=true），8 行外部端点占位（enabled=false）。
// local 行必须是 seats 里的键；external 行不参与本轮派发（T2 逐端点开）。
export const STRATEGY_ROUTES = Object.freeze([
  { id: 'local-code', intent: ['代码', 'code', '修复', 'bug', 'debug', '重构', 'refactor'], group: 'agent-code', primary: 'kilo', fallbacks: ['opencode', 'cline'], enabled: true },
  { id: 'local-page', intent: ['页面', 'page', 'ui', '前端', '截图'], group: 'agent-page', primary: 'opencode', fallbacks: ['cline', 'kilo'], enabled: true },
  { id: 'local-quick', intent: ['快', 'quick', '摘要', '总结'], group: 'agent-quick', primary: 'pi', fallbacks: ['omp', 'opencode'], enabled: true },
  { id: 'local-review', intent: ['审查', 'review', '检查'], group: 'agent-code', primary: 'cline', fallbacks: ['omp', 'kilo'], enabled: true },
  { id: 'local-default', intent: ['默认', 'general'], group: 'agent-auto', primary: 'opencode', fallbacks: ['kilo', 'omp', 'cline', 'pi'], enabled: true },
  { id: 'ext-cowork', intent: ['cowork'], group: 'external', primary: 'cowork', fallbacks: [], enabled: false, external: true },
  { id: 'ext-codex', intent: ['codex'], group: 'external', primary: 'codex', fallbacks: [], enabled: false, external: true },
  { id: 'ext-workbuddy', intent: ['workbuddy'], group: 'external', primary: 'workbuddy', fallbacks: [], enabled: false, external: true },
  { id: 'ext-astron', intent: ['astron'], group: 'external', primary: 'astron', fallbacks: [], enabled: false, external: true },
  { id: 'ext-saa', intent: ['saa'], group: 'external', primary: 'saa', fallbacks: [], enabled: false, external: true },
  { id: 'ext-agentscope', intent: ['agentscope'], group: 'external', primary: 'agentscope', fallbacks: [], enabled: false, external: true },
  { id: 'ext-n8n', intent: ['n8n'], group: 'external', primary: 'n8n', fallbacks: [], enabled: false, external: true },
  { id: 'ext-cindy', intent: ['cindy'], group: 'external', primary: 'cindy', fallbacks: [], enabled: false, external: true }
]);

/** 读 agent-providers.json 的席位真源；文件损坏时回落内置五席（不静默扩席） */
export function loadSeatNames(configPath = SEATS_CONFIG_PATH) {
  try {
    const doc = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (Array.isArray(doc.seats) && doc.seats.length) return doc.seats.slice();
  } catch { /* 回落 */ }
  return Object.keys(REGISTRY_V2.seats);
}

/** 按策略表挑行：intent 关键词命中 → 行；否则 local-default */
export function matchStrategy(intent) {
  const text = String(Array.isArray(intent) ? intent.join(' ') : intent || '').toLowerCase();
  for (const row of STRATEGY_ROUTES) {
    if (!row.enabled) continue;
    if (row.intent.some(k => text.includes(String(k).toLowerCase()))) return row;
  }
  return STRATEGY_ROUTES.find(r => r.id === 'local-default');
}

const normalizeAvailable = available => {
  if (available === null || available === undefined) return null;
  if (available instanceof Set) return available;
  if (Array.isArray(available)) return new Set(available.map(s => String(s)));
  return null;
};

/**
 * 席位健康检查（纯函数，**不发起任何外部探测**）。
 * @param {string} seat
 * @param {{available?: string[]|Set<string>|null, registry?: object}} opts
 *   available = 调用方注入的可用席位集合；null/缺省 = 未探测 → 一律视为可用（不虚构「不可用」）。
 */
export function healthcheckSeat(seat, { available = null, registry = REGISTRY_V2 } = {}) {
  const row = registry.seats?.[seat];
  if (!row) return { ok: false, seat, reason: 'unknown-seat' };
  const set = normalizeAvailable(available);
  if (!set) return { ok: true, seat, reason: 'unprobed', kind: row.kind };
  if (set.has(seat)) return { ok: true, seat, reason: 'available', kind: row.kind };
  return { ok: false, seat, reason: 'not-available', kind: row.kind };
}

/**
 * 席位解析 + fallback：
 *   候选 = [requested, ...seat.fallback_order]；逐个 healthcheck，首个可用即命中。
 * 返回 { seat, fallback, skipped:[{seat, reason}], strategy }（fallback=true 即命中一次降级）。
 */
export function resolveSeat(requested, { available = null, intent = '', registry = REGISTRY_V2 } = {}) {
  const strategy = matchStrategy(intent || requested);
  const row = registry.seats?.[requested];
  const chain = [requested, ...(row?.fallback_order || [])];
  const skipped = [];
  for (let i = 0; i < chain.length; i++) {
    const seat = chain[i];
    const hc = healthcheckSeat(seat, { available, registry });
    if (hc.ok) {
      return { seat, fallback: i > 0, fallbackFrom: i > 0 ? requested : null, skipped, strategy: strategy?.id || null };
    }
    skipped.push({ seat, reason: hc.reason });
  }
  return { seat: null, fallback: false, skipped, strategy: strategy?.id || null, error: 'no-healthy-seat' };
}

/** 策略行 → 注册表行快照（供 /router-ops 与测试展示） */
export function registrySnapshot() {
  return {
    version: REGISTRY_V2.version,
    retired_kinds: ['herdr-pane'],
    seats: Object.entries(REGISTRY_V2.seats).map(([name, r]) => ({
      name, kind: r.kind, command: r.command, capability_flags: [...r.capability_flags],
      healthcheck: r.healthcheck, fallback_order: [...r.fallback_order]
    })),
    strategy: STRATEGY_ROUTES.map(r => ({ ...r, intent: [...r.intent], fallbacks: [...r.fallbacks] })),
    localRows: STRATEGY_ROUTES.filter(r => r.enabled).length,
    externalRows: STRATEGY_ROUTES.filter(r => r.external).length
  };
}
