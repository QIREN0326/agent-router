// R2 · 权限判决单调合并（M1，小件）。
// Derived from ruflo@2d4180f plugins/ruflo-mods/hooks/guard/verdict.ts:1-48 (MIT); rewritten for Alma.
//
// 机制（四条语义，逐条对齐）：
//   1. 只收紧：合并结果 = 两个判决里更严的那个（deny > ask > allow），永不放松。
//   2. 并列保留上游 ceiling：我方胜出时，上游的 ceiling（组织要求的审批）必须随行带出，不得丢弃；
//      上游已自带 ceiling 时不被改写。
//   3. 未知最松：上游判决形状不认识（既非 allow/ask/deny）按最松处理，我方意见照样生效。
//   4. 守卫位永不让：deny 已成立时 isFinal，后续再合并也不会退让。
//
// 纯函数，无 IO；Alma 侧作为 policy-gate / governance 的前置判决（§2.1#12）。

export const DECISIONS = Object.freeze(['allow', 'ask', 'deny']);

const RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });

/** 判决形状守卫：只认三值。 */
export function isDecision(value) {
  return value === 'allow' || value === 'ask' || value === 'deny';
}

/**
 * 两判决取更严者。
 * @param {{decision: string, reason?: string, rule?: string, ceiling?: unknown}} chain 上游（引擎）判决
 * @param {{decision: string, reason?: string, rule?: string, ceiling?: unknown}|undefined} ours 我方收紧意见
 * @returns 合并判决；并列时原样返回上游对象（保住其 rule/ceiling 不被重写）
 */
export function stricter(chain, ours) {
  const base = chain && typeof chain === 'object' ? chain : { decision: 'unknown' };
  if (!ours) return base;
  // 未知形状的上游 = 最松（rank -1），保证我方意见不会被「不认识」吞掉
  const chainRank = isDecision(base.decision) ? RANK[base.decision] : -1;
  const ourRank = isDecision(ours.decision) ? RANK[ours.decision] : -1;
  if (ourRank <= chainRank) return base;
  return base.ceiling === undefined || ours.ceiling !== undefined ? ours : { ...ours, ceiling: base.ceiling };
}

/** deny 已成立 = 无可再紧（守卫位永不让）。 */
export const isFinal = verdict => verdict?.decision === 'deny';

/**
 * 合并一串判决（顺序无关，最终都收敛到最严 + 上游 ceiling 保留）。
 * @param {Array<object|undefined>} verdicts 依次为上游→下游或多个来源
 */
export function mergeChain(verdicts = []) {
  let out;
  for (const v of verdicts) out = stricter(out, v);
  return out;
}

/**
 * 与旧权限路径对拍：新判定不得比旧判定更松（S2 尺「权限对拍无放宽」）。
 * @returns {{ok: boolean, relaxed?: boolean, from?: string, to?: string}}
 */
export function assertNoRelaxation(legacyVerdict, mergedVerdict) {
  const from = legacyVerdict?.decision;
  const to = mergedVerdict?.decision;
  const fromRank = isDecision(from) ? RANK[from] : -1;
  const toRank = isDecision(to) ? RANK[to] : -1;
  if (toRank < fromRank) return { ok: false, relaxed: true, from, to };
  return { ok: true, relaxed: false, from, to };
}
