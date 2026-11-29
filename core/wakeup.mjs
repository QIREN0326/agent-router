// P2 · 唤醒三态 + per-issue 延迟队列 + 四层公平派发（M3）。
// Derived from paperclip@629281b1 server/src/modules/wake-queue (MIT); rewritten for Alma.
//
// 机制来源语义（对照 629281b1）：
//   · domain/policy.ts decideWakeAdmission —— 纯函数三态判定（coalesce/defer/proceed），
//     只看 facts 对象，不查库、不读时钟、不读 payload。
//   · application/use-cases.ts runReleaseDrain —— per-issue 延迟队列按 requestedAt 排空、
//     每次释放至多晋升一条（at-most-one promotion）；已汇报的唤醒不重复成 run（幂等）。
//
// Alma 映射：三态判定与队列落就绪判定 tool（本文件）；公平层序为调度 skill 规则（四层见 fairOrder）；
// 放行前先过 C2 图不变量（core/plan-graph.mjs），由调用方串联。
//
// 四层公平（自建层序，语义对齐上游 requestedAt/至多一条晋升；差异走对拍白名单）：
//   L1 per-issue FIFO：同 issue 内按 requestedAt 先到先服务；
//   L2 跨 issue 轮转：每轮每 issue 至多出 1 条（= 上游 at-most-one promotion 的跨 issue 形态）；
//   L3 优先级：priority 数值小者先（缺省 5 = 同级）；
//   L4 老化兜底：同级按全局 requestedAt 最久者先（防饿死）。

/** 三态判定（纯函数；facts 字段语义与上游 WakeAdmissionFacts 逐一对齐）。 */
export function decideWakeAdmission(facts = {}) {
  const {
    isSameExecutionAgent = false,
    shouldDeferFollowupWake = false,
    shouldQueueFollowupForRunningWake = false,
    availableActiveExecutionRunPresent = false,
    allowRunCoalescing = undefined,
    sameDurableActor = undefined
  } = facts;
  if (
    allowRunCoalescing !== false &&
    sameDurableActor !== false &&
    isSameExecutionAgent &&
    !shouldDeferFollowupWake &&
    !shouldQueueFollowupForRunningWake &&
    availableActiveExecutionRunPresent
  ) return { kind: 'coalesce' };
  if (availableActiveExecutionRunPresent) return { kind: 'defer' };
  return { kind: 'proceed' };
}

/**
 * per-issue 延迟队列：唤醒按 issue 分桶；defer 的唤醒带 dueAt（延迟到期才可晋升）；
 * coalesce 的唤醒合并进目标唤醒（wakeIds 去重合账，来源语义 = mergeWakeCommentIds）。
 */
export function createWakeQueue({ clock = () => new Date() } = {}) {
  /** @type {Map<string, object[]>} issueId → wakes（按 requestedAt 升序） */
  const buckets = new Map();
  const history = [];

  const bucket = issueId => {
    if (!buckets.has(issueId)) buckets.set(issueId, []);
    return buckets.get(issueId);
  };

  return {
    /** 入队一条唤醒。返回三态处理结果。 */
    enqueue({ issueId, wakeId, agent = 'agent', priority = 5, requestedAt = null, delayMs = 0, reason = 'wake' }) {
      const at = requestedAt ?? clock().toISOString();
      const entry = { issue_id: issueId, wake_id: wakeId, agent, priority, requested_at: at, due_at: delayMs ? new Date(Date.parse(at) + delayMs).toISOString() : at, reason, wake_ids: [wakeId] };
      const q = bucket(issueId);
      // 同 issue + 同 agent 的未到期唤醒 → coalesce（合并 wakeIds，不新增行）
      const target = q.find(w => w.agent === agent && w.wake_id !== wakeId);
      if (target && target.due_at === entry.due_at) {
        target.wake_ids = [...new Set([...target.wake_ids, ...entry.wake_ids])];
        history.push({ action: 'coalesce', issue_id: issueId, wake_id: wakeId, into: target.wake_id });
        return { kind: 'coalesce', into: target.wake_id };
      }
      if (delayMs > 0) {
        q.push(entry);
        history.push({ action: 'defer', issue_id: issueId, wake_id: wakeId, due_at: entry.due_at });
        return { kind: 'defer', due_at: entry.due_at };
      }
      q.push(entry);
      history.push({ action: 'proceed', issue_id: issueId, wake_id: wakeId });
      return { kind: 'proceed', wake: entry };
    },

    /** 到期唤醒（due_at ≤ now）才可晋升；未到期留在队里。 */
    dueOf(issueId, now = clock().toISOString()) {
      return (buckets.get(issueId) || []).filter(w => w.due_at <= now);
    },

    /** 四层公平序：L1 per-issue FIFO → L2 跨 issue 轮转（每 issue 每轮 1 条）→ L3 优先级 → L4 老化。 */
    fairOrder(now = clock().toISOString()) {
      const round = [];
      const perIssue = [];
      for (const [issueId, wakes] of [...buckets.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const due = wakes.filter(w => w.due_at <= now).sort((a, b) => Date.parse(a.requested_at) - Date.parse(b.requested_at)); // L1
        if (due.length) perIssue.push(due);
      }
      // L2 轮转：每轮每 issue 取 1 条；L3/L4 决定同轮次序（priority 升序，其次 requested_at 最久）
      let depth = 0;
      while (perIssue.some(p => p.length > depth)) {
        const layer = perIssue.filter(p => p[depth]).map(p => p[depth]);
        layer.sort((a, b) => (a.priority - b.priority) || (Date.parse(a.requested_at) - Date.parse(b.requested_at)));
        round.push(...layer);
        depth += 1;
      }
      return round;
    },

    /** 晋升一条唤醒（出队）；上游口径：每次释放至多一条。 */
    promote(issueId, now = clock().toISOString()) {
      const wakes = buckets.get(issueId) || [];
      const due = wakes.filter(w => w.due_at <= now).sort((a, b) => Date.parse(a.requested_at) - Date.parse(b.requested_at));
      if (!due.length) return null;
      const pick = due[0];
      buckets.set(issueId, wakes.filter(w => w !== pick));
      return pick;
    },

    size(issueId) { return (buckets.get(issueId) || []).length; },
    history: () => [...history]
  };
}

/**
 * 幂等键合并（与 C1 租约共用语义）：同 key 的唤醒不重复派发。
 * 返回 {dispatch:true, key} 或 {dispatch:false, reason:'IDEMPOTENCY_DUPLICATE'}。
 */
export function mergeByIdempotencyKey(seenKeys, key) {
  if (!key) return { dispatch: true, key: null };
  if (seenKeys.has(key)) return { dispatch: false, reason: 'IDEMPOTENCY_DUPLICATE', key };
  seenKeys.add(key);
  return { dispatch: true, key };
}
