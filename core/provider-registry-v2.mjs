// OWNER: FACTORY
// S1 注册表 v2：provider/seat 行 = {kind, command, capability_flags[], healthcheck, fallback_order}
// 数据来源：core/agent-providers.json（席位/组）+ 本机 herdr 实况（pane 现查，不缓存）。
// 只做「席位解析 + 健康检查 + fallback 映射」；派发仍由 router.mjs / scheduler 负责。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentList } from '../lib/herdr.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SEATS_CONFIG_PATH = path.join(HERE, 'agent-providers.json');

// 本地五席（与 core/agent-providers.json 的 seats 对齐）。kind=herdr-pane：命令模板只作审计展示，
// 真派发走 lib/herdr.mjs（pane_id 每轮现查，禁止硬编码/缓存）。
export const REGISTRY_V2 = Object.freeze({
  version: 2,
  seats: {
    opencode: {
      kind: 'herdr-pane',
      command: 'herdr agent prompt <pane>',
      capability_flags: ['code', 'ui', 'tools', 'long-run'],
      healthcheck: { kind: 'agent-list', agent: 'opencode', pick: 'oldest-idle' },
      fallback_order: ['kilo', 'cline', 'omp']
    },
    kilo: {
      kind: 'herdr-pane',
      command: 'herdr agent prompt <pane>',
      capability_flags: ['code', 'refactor', 'tools'],
      healthcheck: { kind: 'agent-list', agent: 'kilo', pick: 'oldest-idle' },
      fallback_order: ['opencode', 'cline']
    },
    omp: {
      kind: 'herdr-pane',
      command: 'herdr agent prompt <pane>',
      capability_flags: ['code', 'review', 'tools'],
      healthcheck: { kind: 'agent-list', agent: 'omp', pick: 'oldest-idle' },
      fallback_order: ['opencode', 'cline']
    },
    cline: {
      kind: 'herdr-pane',
      command: 'herdr agent prompt <pane>',
      capability_flags: ['review', 'code', 'tools'],
      healthcheck: { kind: 'agent-list', agent: 'cline', pick: 'oldest-idle' },
      fallback_order: ['kilo', 'opencode']
    },
    pi: {
      kind: 'herdr-pane',
      command: 'herdr agent prompt <pane>',
      capability_flags: ['quick', 'summary', 'chat'],
      healthcheck: { kind: 'agent-list', agent: 'pi', pick: 'oldest-idle' },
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

/**
 * 席位健康检查（纯函数，live 可注入）。
 * live = parseAgentList 的输出（[{paneId, agent, agentStatus, focused, ...}]）。
 * 规则：同 agent 的 pane 里优先 idle/done 且未聚焦；working 视为忙（可 fallback）。
 */
export function healthcheckSeat(seat, { live = null, registry = REGISTRY_V2 } = {}) {
  const row = registry.seats?.[seat];
  if (!row) return { ok: false, seat, reason: 'unknown-seat' };
  if (row.kind !== 'herdr-pane') return { ok: true, seat, paneId: null, reason: 'non-pane' };
  if (!Array.isArray(live)) return { ok: false, seat, reason: 'no-live-list' };
  const mine = live.filter(a => a.agent === seat);
  if (!mine.length) return { ok: false, seat, reason: 'no-pane' };
  const usable = mine.filter(a => !a.focused && a.agentStatus !== 'working');
  const chosen = (usable.length ? usable : mine.filter(a => a.agentStatus !== 'working'))[0] || null;
  if (!chosen) return { ok: false, seat, reason: 'busy-or-focused', panes: mine.map(a => a.paneId) };
  return { ok: true, seat, paneId: chosen.paneId, pane: chosen, reason: 'ok' };
}

/**
 * 席位解析 + fallback：
 *   候选 = [requested, ...seat.fallback_order]；逐个 healthcheck，首个可用即命中。
 * 返回 { seat, paneId, fallback, skipped:[{seat, reason}], strategy }（fallback=true 即命中一次降级）。
 */
export function resolveSeat(requested, { live = null, intent = '', registry = REGISTRY_V2 } = {}) {
  const strategy = matchStrategy(intent || requested);
  const row = registry.seats?.[requested];
  const chain = [requested, ...(row?.fallback_order || [])];
  const skipped = [];
  for (let i = 0; i < chain.length; i++) {
    const seat = chain[i];
    const hc = healthcheckSeat(seat, { live, registry });
    if (hc.ok) {
      return { seat, paneId: hc.paneId, fallback: i > 0, fallbackFrom: i > 0 ? requested : null, skipped, strategy: strategy?.id || null };
    }
    skipped.push({ seat, reason: hc.reason });
  }
  return { seat: null, paneId: null, fallback: false, skipped, strategy: strategy?.id || null, error: 'no-healthy-seat' };
}

/** 策略行 → 注册表行快照（供 /router-ops 与测试展示） */
export function registrySnapshot() {
  return {
    version: REGISTRY_V2.version,
    seats: Object.entries(REGISTRY_V2.seats).map(([name, r]) => ({
      name, kind: r.kind, command: r.command, capability_flags: [...r.capability_flags],
      healthcheck: r.healthcheck, fallback_order: [...r.fallback_order]
    })),
    strategy: STRATEGY_ROUTES.map(r => ({ ...r, intent: [...r.intent], fallbacks: [...r.fallbacks] })),
    localRows: STRATEGY_ROUTES.filter(r => r.enabled).length,
    externalRows: STRATEGY_ROUTES.filter(r => r.external).length
  };
}
