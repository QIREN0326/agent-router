// OWNER: FACTORY
// M4 S2/S3 · 派发面双轨闸（ROUTER_SCHED）。
//
//   ROUTER_SCHED=alma（默认）→ core/sched-native.mjs（Alma 原生派发执行器，判定走 core/readiness.mjs）
//   ROUTER_SCHED=legacy     → core/scheduler.mjs（旧 Scheduler，文件逐字未改，一键回退）
//
// 两条路对外形状一致（active/idle/kick/cancel/drain + started/queued/blocked/error/idle 事件），
// 因此 router.mjs 只认这一个闸，不认识具体实现；旧实现只经**动态 import** 引入（静态引用图里已解线）。
//
// 非法值回落 alma（fail-safe：新路径有对拍白名单兜底；旧路径只在显式要求时启用）。
export const SCHED_MODES = Object.freeze(['alma', 'legacy']);

/** 解析档位（默认 alma；`legacy` 一键回旧）。 */
export function schedMode(env = process.env) {
  const raw = String(env?.ROUTER_SCHED || 'alma').trim().toLowerCase();
  return SCHED_MODES.includes(raw) ? raw : 'alma';
}

/** 人类可读的档位说明（启动横幅/回滚提示共用同一口径）。 */
export function schedSwitchHint(mode = 'alma') {
  return mode === 'legacy'
    ? '派发=legacy（旧 Scheduler，ROUTER_SCHED=alma 可切回原生）'
    : '派发=alma（原生执行器 + scheduling skill；ROUTER_SCHED=legacy 一键回旧）';
}

/**
 * 建立派发执行器（按档位选实现）。
 * @param {{ board: object, agents: string[], concurrency?: Record<string, number>, run: Function }} opts
 * @param {{ mode?: 'alma'|'legacy' }} [gate]
 * @returns {Promise<{ mode: 'alma'|'legacy', scheduler: object }>}
 */
export async function createScheduler(opts, { mode = schedMode() } = {}) {
  if (mode === 'legacy') {
    const { Scheduler } = await import('./scheduler.mjs');
    return { mode: 'legacy', scheduler: new Scheduler(opts) };
  }
  const { AlmaScheduler } = await import('./sched-native.mjs');
  return { mode: 'alma', scheduler: new AlmaScheduler(opts) };
}
