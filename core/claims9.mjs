// R4 · Claims 9 态最小集（M2 主干：状态机 + 宽限 + 进度保护；contest/HLC 字段预留，逻辑 M3+ 补）。
// Derived from ruflo@2d4180f v3/@claude-flow/claims/src/domain (MIT); rewritten for Alma.
//
// 机制来源语义（对照 2d4180f）：9 态生命周期（types.ts ClaimStatus）、
// steal 前置检查（rules.ts:225-285——宽限未过 GRACE_NOT_ENDED / 进度保护 PROGRESS_PROTECTED /
// contest 未决 CONTEST_PENDING）、高进度（>75%）claim 不可移动（rules.ts:463-474）、
// HLC 单机退化（work-stealing-service.ts ADR-101 Component A）。
//
// 纪律：schema 只增不改（G7）；本阶 contest/HLC 只落字段与预留函数签名，不接调度。
import { CLAIM_STATES as CLAIMS5_STATES } from './claims.mjs';

/** 9 态（Ruflo ClaimStatus 逐态对齐，顺序即文档序）。 */
export const CLAIM9_STATES = Object.freeze([
  'active', 'pending_handoff', 'in_review', 'completed',
  'released', 'expired', 'paused', 'blocked', 'stealable'
]);

/** 宽限 10 分钟（R4 口径）；进度保护阈值 75%。 */
export const GRACE_MS = 10 * 60 * 1000;
export const MIN_PROGRESS_TO_PROTECT = 75;

/** 合法转移表（未列出 = 非法，transition 拒绝）。 */
const TRANSITIONS = Object.freeze({
  active: ['pending_handoff', 'in_review', 'paused', 'blocked', 'stealable', 'released', 'completed'],
  pending_handoff: ['active', 'released', 'expired'],
  in_review: ['completed', 'active', 'blocked'],
  paused: ['active', 'released', 'expired'],
  blocked: ['active', 'stealable', 'released', 'expired'],
  stealable: ['active', 'released', 'expired'],
  completed: [],
  released: [],
  expired: []
});

/** 新建 claim（active）。HLC 字段预留：单机退化 = wall + 单调计数。 */
export function createClaim({ issueId, claimantId, now = Date.now(), hlc = null }) {
  return {
    claim_id: `claim-${issueId}-${claimantId}-${now}`,
    issue_id: issueId,
    claimant_id: claimantId,
    status: 'active',
    progress: 0,
    last_heartbeat: now,
    stealable_at: now + GRACE_MS,
    contest_info: null, // 预留：{ by, reason, resolution? }，逻辑 M3+
    hlc: hlc || hlcNext(null, now), // 预留：ADR-101 单机退化
    created_at: now
  };
}

/** HLC 单机退化（预留）：wall 回拨时计数递增保单调。 */
export function hlcNext(prev, wall = Date.now()) {
  if (!prev) return { wall, counter: 0 };
  if (wall > prev.wall) return { wall, counter: 0 };
  return { wall: prev.wall, counter: prev.counter + 1 };
}

/** 状态转移（不合法 = 拒绝，返回原因而非抛异常）。 */
export function transition(claim, to, now = Date.now()) {
  if (!CLAIM9_STATES.includes(to)) return { ok: false, reason: 'UNKNOWN_STATE', detail: to };
  const from = claim.status;
  if (!(TRANSITIONS[from] || []).includes(to)) {
    return { ok: false, reason: 'ILLEGAL_TRANSITION', from, to };
  }
  return {
    ok: true,
    claim: { ...claim, status: to, hlc: hlcNext(claim.hlc, now), ...(to === 'expired' ? { expired_at: now } : {}) }
  };
}

/** 心跳续期：刷新 last_heartbeat / stealable_at（宽限重新起算）与进度。 */
export function heartbeat(claim, now = Date.now(), progress = null) {
  return {
    ...claim,
    last_heartbeat: now,
    stealable_at: now + GRACE_MS,
    ...(progress != null ? { progress: Math.max(0, Math.min(100, progress)) } : {}),
    hlc: hlcNext(claim.hlc, now)
  };
}

/**
 * steal 前置检查（rules.ts:225-285 语义）：
 * 宽限未过 / 进度 ≥75% 保护 / contest 未决 —— 任一命中即拒绝。
 */
export function canSteal(claim, now = Date.now(), { minProgressToProtect = MIN_PROGRESS_TO_PROTECT } = {}) {
  if (now < claim.stealable_at) {
    return { ok: false, code: 'GRACE_NOT_ENDED', detail: `宽限未过，${new Date(claim.stealable_at).toISOString()} 后可回收` };
  }
  if (claim.progress >= minProgressToProtect) {
    return { ok: false, code: 'PROGRESS_PROTECTED', detail: `进度 ${claim.progress}% ≥ ${minProgressToProtect}% 保护线` };
  }
  if (claim.contest_info && !claim.contest_info.resolution) {
    return { ok: false, code: 'CONTEST_PENDING', detail: 'contest 未决' };
  }
  return { ok: true, code: null };
}

/** 过期回收判定（M2 验收口径：宽限期内不回收、超期可回收）。 */
export function reclaimable(claim, now = Date.now(), opts = {}) {
  return canSteal(claim, now, opts);
}

/** contest 字段预留（逻辑 M3+ 补；本阶只保证 schema 往返）。 */
export function contestSteal(claim, by, reason, now = Date.now()) {
  return { ...claim, contest_info: { by, reason, raised_at: now, resolution: null }, hlc: hlcNext(claim.hlc, now) };
}

export function resolveContest(claim, winner, reason, now = Date.now()) {
  return {
    ...claim,
    contest_info: { ...(claim.contest_info || {}), resolution: { winner, reason, resolved_at: now } },
    hlc: hlcNext(claim.hlc, now)
  };
}

/** S0 并表兼容：9 态 → 既有 5 态投影（core/claims.mjs 面），只读。 */
export function toClaims5(status) {
  switch (status) {
    case 'active': return 'CLAIMED';
    case 'stealable': return 'STEALABLE';
    case 'pending_handoff': return 'HANDED_OFF';
    case 'in_review': return 'COMPLETED';
    case 'completed': return 'COMPLETED';
    case 'released': return 'UNCLAIMED';
    case 'expired': return 'UNCLAIMED';
    case 'paused': return 'CLAIMED';
    case 'blocked': return 'CLAIMED';
    default: return CLAIMS5_STATES[0];
  }
}
