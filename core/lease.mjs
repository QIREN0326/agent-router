// C1 · 唤醒队列租约：心跳续期 + 过期回收 + 幂等键合并 + 原子占位 + stop_unverified 禁重试（M3⑦）。
// Derived from 2af6f3f5d4 src-tauri/src/multi_agent/store.rs:1036-2108 / executor.rs:2207 (MIT); rewritten for Alma.
//
// 机制来源语义（对照 51525c6）：队列唤醒、租约心跳续期、过期回收、幂等键合并重复唤醒、
// CAS 抢占（本仓单写者收敛后降级为「原子占位」）、stop_unverified 禁重试。
//
// 运行位置（spec M3⑦）：先挂 router.mjs 执行器侧（单写者进程内），M4 瘦身后随执行器迁移。
// 回滚：ROUTER_LEASE=off → fail-safe（不回收只告警）。
import { mergeByIdempotencyKey } from './wakeup.mjs';

/** 租约档位开关：on（默认）| off（fail-safe：不回收只告警）。 */
export function leaseMode(env = process.env) {
  const raw = String(env.ROUTER_LEASE ?? '').trim().toLowerCase();
  if (!raw || raw === 'on') return 'on';
  if (raw === 'off') return 'off';
  throw new Error(`ROUTER_LEASE 只能是 on 或 off（收到 "${raw}"）`);
}

/**
 * 租约管理器（进程内单写者）。
 * @param {{ ttlMs?: number, clock?: () => Date, mode?: 'on'|'off' }} opts
 */
export function createLeaseManager({ ttlMs = 10 * 60 * 1000, clock = () => new Date(), mode = null } = {}) {
  /** @type {Map<string, object>} taskId → lease */
  const leases = new Map();
  const seenKeys = new Set();
  const alerts = [];

  const isExpired = lease => (clock().getTime() - lease.heartbeat_at) >= ttlMs;

  return {
    /**
     * 原子占位（CAS 降级形态）：同 task 只有一个持有者；同 idempotency_key 重放 = 合并不双派。
     * @returns {{ok:true, lease, deduped?:boolean} | {ok:false, code:'LEASE_HELD'|'IDEMPOTENCY_DUPLICATE', lease?}}
     */
    acquire(taskId, runId, { idempotencyKey = null, stopUnverified = false } = {}) {
      const held = leases.get(taskId);
      // 同 task + 同 run + 同 key 重放 = 幂等覆盖不双派；其余走全局幂等键合并（跨任务重复 = 拦截）
      const deduped = !!(idempotencyKey && held && held.idempotency_key === idempotencyKey && held.run_id === runId);
      if (!deduped) {
        const merge = mergeByIdempotencyKey(seenKeys, idempotencyKey);
        if (!merge.dispatch) return { ok: false, code: 'IDEMPOTENCY_DUPLICATE', key: idempotencyKey };
      }
      if (held && held.run_id !== runId && !isExpired(held)) return { ok: false, code: 'LEASE_HELD', lease: held };
      const lease = {
        task_id: taskId, run_id: runId, idempotency_key: idempotencyKey,
        acquired_at: clock().getTime(), heartbeat_at: clock().getTime(),
        stop_unverified: !!stopUnverified, reclaimed: false
      };
      leases.set(taskId, lease); // 同 run 重入 = 幂等覆盖（原子占位）
      return { ok: true, lease, deduped };
    },

    /** 心跳续期：刷新 heartbeat_at。 */
    heartbeat(taskId, runId) {
      const lease = leases.get(taskId);
      if (!lease || lease.run_id !== runId) return { ok: false, code: 'LEASE_HELD' };
      lease.heartbeat_at = clock().getTime();
      return { ok: true, lease };
    },

    /**
     * 过期回收：TTL 外的租约标记 reclaimed 并移除。
     * stop_unverified 租约回收后**永不重派**（禁重试语义，返回 no_retry 标记给调用方断言）。
     * mode=off（fail-safe）：不回收只告警。
     */
    reapExpired() {
      const modeNow = mode ?? 'on';
      const reaped = [];
      for (const [taskId, lease] of [...leases.entries()]) {
        if (!isExpired(lease)) continue;
        if (modeNow === 'off') {
          alerts.push({ task_id: taskId, at: clock().toISOString(), note: 'lease expired but ROUTER_LEASE=off（fail-safe：只告警不回收）' });
          continue;
        }
        lease.reclaimed = true;
        leases.delete(taskId);
        reaped.push({ task_id: taskId, run_id: lease.run_id, no_retry: !!lease.stop_unverified });
      }
      return reaped;
    },

    /** 释放（正常收尾）。 */
    release(taskId, runId) {
      const lease = leases.get(taskId);
      if (!lease || lease.run_id !== runId) return { ok: false, code: 'LEASE_HELD' };
      leases.delete(taskId);
      return { ok: true };
    },

    /** stop_unverified 禁重试断言面：被标记的 run 永不重派。 */
    canRedispatch(taskId, runId) {
      const lease = leases.get(taskId);
      if (lease && lease.run_id === runId && lease.stop_unverified) return { ok: false, reason: 'stop_unverified 禁重试' };
      return { ok: true };
    },

    leaseOf: taskId => leases.get(taskId) || null,
    get size() { return leases.size; },
    alerts: () => [...alerts]
  };
}
