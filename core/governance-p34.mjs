// OWNER: FACTORY
// M4 S4/S5 · P3 结算账本 + P4 预算 hardstop（**选项 A：就地复用 core/governance.mjs，不重写**）。
//
// 决策（已拍板，见 docs/adr/adr-p3p4-governance-reuse.md）：
//   P3 结算账本 ← core/governance.mjs#Ledger（R3 期自建，带单测 core/test-governance.mjs）
//   P4 预算 hardstop ← core/governance.mjs#BudgetBook + ToolGateway.authorize / InterruptController
//   本文件只做「投影 + 预留（reservation）+ 声明映射」，不改 governance.mjs 一行。
//
// 口径诚实声明：P3 的 5 步序是本仓对 Ledger 事件序的规范化投影（Alma 自建口径），
// **未逐行对齐 Paperclip `629281b1`**——这是选项 A 明示接受的取舍，faithful 对齐留 M5+ 独立加固项。
//
// 双轨可切：ROUTER_GOVERNANCE_MODE=monitor（默认，只记不拦）/ enforce（耗尽硬停）；
//           ROUTER_GOVERNANCE=off（完全不挂，等价 legacy）。
import { DEFAULT_COSTS, GovernanceDeniedError } from './governance.mjs';

/** P3 结算 5 步序（本仓口径；顺序即账目生命周期的合法推进序）。 */
export const SETTLEMENT_STEPS = Object.freeze(['open', 'authorize', 'halt', 'adjudicate', 'close']);

/**
 * 账本条目 → 结算步（未归类的条目返回 null，不参与 5 步序）。
 * @param {object} entry Ledger.record 产出的行
 * @returns {'open'|'authorize'|'halt'|'adjudicate'|'close'|null}
 */
export function stepOfEntry(entry = {}) {
  const et = String(entry.eventType || '');
  if (et === 'settle:open') return 'open';
  if (et === 'settle:close') return 'close';
  if (et === 'gov:budget_halted' || et === 'gov:interrupted') return 'halt';
  if (et === 'gov:adjudicated' || et === 'gov:resumed') return 'adjudicate';
  if (et === 'gov:call') return 'authorize';
  return null;
}

/**
 * P3 结算账本：Ledger 的结算投影（只读投影 + 开/闭账两个相位标记）。
 * 只追加、不修改历史；一次调用的成本/余额仍由 Ledger 的 gov:call 行承载。
 */
export class P3SettlementLedger {
  /** @param {{ ledger: object }} opts */
  constructor({ ledger } = {}) {
    if (!ledger || typeof ledger.record !== 'function') throw new Error('P3SettlementLedger 需要 governance Ledger');
    this.ledger = ledger;
    this.closed = new Set();
  }

  /** 开账：一个 run 的结算从此开始（预算上限随行落账）。 */
  open({ runId, taskId = null, budget = Infinity } = {}) {
    if (!runId) throw new Error('P3SettlementLedger.open 需要 runId');
    const row = this.ledger.record({
      runId, taskId, decision: 'open', allowed: true, eventType: 'settle:open', reason: 'settlement-opened',
      extra: { budget: Number.isFinite(Number(budget)) ? Number(budget) : null }
    });
    this.closed.delete(String(runId));
    return row;
  }

  /** 闭账：run 终结后的结算收口（state 记最终 run 状态）。 */
  close({ runId, state = 'CLOSED', note = null } = {}) {
    if (!runId) throw new Error('P3SettlementLedger.close 需要 runId');
    const row = this.ledger.record({
      runId, decision: 'close', allowed: true, eventType: 'settle:close',
      reason: note || `settlement-closed:${state}`, extra: { runState: state }
    });
    this.closed.add(String(runId));
    return row;
  }

  entries(runId) { return this.ledger.byRun(String(runId)); }

  /**
   * 结算单（5 步序投影 + 合计）。`order_ok` 表示 5 步在账本里的出现顺序合法
   * （open 先于 authorize、halt 先于 adjudicate、close 最后）。
   */
  statement(runId) {
    const rows = this.entries(runId);
    const steps = { open: [], authorize: [], halt: [], adjudicate: [], close: [] };
    for (const row of rows) {
      const step = stepOfEntry(row);
      if (step) steps[step].push(row);
    }
    const charged = rows.reduce((sum, r) => sum + (Number(r.cost) || 0), 0);
    const calls = steps.authorize.length;
    const allowed = steps.authorize.filter(r => r.allowed).length;
    const denied = calls - allowed;
    const lastWithRemaining = [...rows].reverse().find(r => r.remaining !== null && r.remaining !== undefined);
    const firstIndex = step => (steps[step].length ? rows.indexOf(steps[step][0]) : -1);
    const orderChecks = [];
    if (steps.open.length && steps.authorize.length) orderChecks.push(firstIndex('open') < firstIndex('authorize'));
    if (steps.halt.length && steps.adjudicate.length) orderChecks.push(firstIndex('halt') < firstIndex('adjudicate'));
    if (steps.open.length) orderChecks.push(firstIndex('open') === 0);
    if (steps.close.length) orderChecks.push(firstIndex('close') === rows.length - 1);
    const order_ok = orderChecks.every(Boolean);
    return {
      runId: String(runId),
      opened: steps.open.length > 0,
      closed: this.closed.has(String(runId)) || steps.close.length > 0,
      steps: {
        open: steps.open.length,
        authorize: { total: calls, allowed, denied, interrupted: steps.halt.length },
        halt: steps.halt.length,
        adjudicate: steps.adjudicate.length,
        close: steps.close.length
      },
      totals: { charged, remaining: lastWithRemaining ? lastWithRemaining.remaining : null },
      order_ok: steps.open.length > 0 ? order_ok : true,
      rows
    };
  }
}

/**
 * P4 预算 hardstop：BudgetBook 之上的「预留（reservation）→ 提交/释放」+ 耗尽硬停。
 * reserve 只是把额度**先占住**（不扣 spent），commit 才真正扣费——避免并发调用各自看到旧余额后超支。
 * enforce：可用额度不足以覆盖本次预留 → run HALTED + 拒绝；monitor：只记（decision=monitor:over），永不拦。
 */
export class P4BudgetHardstop {
  /** @param {{ budgets: object, mode?: 'monitor'|'enforce' }} opts */
  constructor({ budgets, mode = null } = {}) {
    if (!budgets || typeof budgets.charge !== 'function') throw new Error('P4BudgetHardstop 需要 governance BudgetBook');
    this.budgets = budgets;
    this.mode = mode || budgets.mode || 'monitor';
    this.holds = new Map();   // runId -> Map(holdId -> { units, purpose, at })
    this.seq = 0;
  }

  get enforcing() { return this.mode === 'enforce'; }

  holdsOf(runId) { return [...(this.holds.get(String(runId)) || new Map()).values()]; }
  heldUnits(runId) { return this.holdsOf(runId).reduce((sum, h) => sum + h.units, 0); }

  /** 剩余可用 = limit - spent - held（limit=Infinity 时恒为 Infinity）。 */
  available(runId) {
    const run = this.budgets.get(runId);
    if (!run) return null;
    const held = this.heldUnits(runId);
    return Number.isFinite(run.limit) ? run.limit - run.spent - held : Infinity;
  }

  /** 预留额度（peer 并发安全：先占后退）。 */
  reserve({ runId, units = 0, purpose = 'call' } = {}) {
    const run = this.budgets.get(runId);
    if (!run) return { ok: false, reason: 'unknown-run', runId: String(runId) };
    const cost = Math.max(0, Number(units) || 0);
    const available = this.available(runId);
    const holdId = `hold_${++this.seq}`;
    const bucket = this.holds.get(String(runId)) || new Map();
    bucket.set(holdId, { holdId, units: cost, purpose, at: new Date().toISOString() });
    this.holds.set(String(runId), bucket);
    return { ok: true, holdId, units: cost, available, state: run.state };
  }

  /** 提交预留：真正扣费（BudgetBook.charge）；enforce 超额即 run HALTED。 */
  commit({ runId, holdId } = {}) {
    const bucket = this.holds.get(String(runId));
    const hold = bucket?.get(String(holdId));
    if (!hold) return { ok: false, reason: 'unknown-hold', runId: String(runId), holdId };
    bucket.delete(String(holdId));
    const charge = this.budgets.charge({ runId, units: hold.units });
    return { ...charge, holdId: hold.holdId, units: hold.units, purpose: hold.purpose };
  }

  /** 释放预留（调用失败/取消时退额，不扣 spent）。 */
  release({ runId, holdId } = {}) {
    const bucket = this.holds.get(String(runId));
    const hold = bucket?.get(String(holdId));
    if (!hold) return { ok: false, reason: 'unknown-hold', runId: String(runId), holdId };
    bucket.delete(String(holdId));
    return { ok: true, released: hold.units, available: this.available(runId) };
  }

  /** hardstop 判定（不扣费，只看余额）：enforce 不足 → run HALTED；monitor → 只记。 */
  guard({ runId, units = 0 } = {}) {
    const run = this.budgets.get(runId);
    if (!run) return { decision: 'unknown-run', allow: false, reason: `unknown-run:${runId}` };
    const cost = Math.max(0, Number(units) || 0);
    const available = this.available(runId);
    // 已硬停/终态的 run 一律不再放行（额度回来也不放，必须走人工裁决 + topUp 复位）
    if (run.state !== 'RUNNING') return { decision: 'hardstop', allow: false, available, cost, reason: `run-${String(run.state).toLowerCase()}`, state: run.state };
    if (!Number.isFinite(available) || cost <= available) return { decision: 'affordable', allow: true, available, cost };
    if (this.enforcing) {
      const halted = this.budgets.halt({ runId, reason: `budget-exhausted:${run.spent}+${cost}>${run.limit}` });
      return {
        decision: 'hardstop', allow: false, available, cost,
        reason: `budget-exhausted:${run.spent}+${cost}>${run.limit}`,
        state: halted.state ?? 'HALTED'
      };
    }
    return { decision: 'monitor:over', allow: true, available, cost, reason: `monitor-only:${run.spent}+${cost}>${run.limit}` };
  }

  /** 对账：限/已花/已占/可用/状态一处给齐（供 ledger 与 /health 侧核对）。 */
  reconcile(runId) {
    const run = this.budgets.get(runId);
    if (!run) return null;
    const held = this.heldUnits(runId);
    return {
      runId: String(runId), limit: Number.isFinite(run.limit) ? run.limit : null,
      spent: run.spent, held, available: this.available(runId), state: run.state,
      holds: this.holdsOf(runId)
    };
  }

  clear(runId) { this.holds.delete(String(runId)); }
}

/**
 * governance ↔ 15 点映射声明（P3/P4 就地接、P5/C3/R5 降级、连带复用点）。
 * 这张表是选项 A 的「接受口径」书面化：谁是谁的实作、faithful 到什么程度、回滚怎么走。
 */
export const GOVERNANCE_POINT_MAP = Object.freeze({
  P3: {
    point: 'P3', mechanism: '结算账本（settlement ledger）', status: 'landed',
    impl: ['core/governance.mjs#Ledger', 'core/governance-p34.mjs#P3SettlementLedger'],
    steps: [...SETTLEMENT_STEPS],
    fidelity: '选项 A：复用 R3 期自建 Ledger + 本仓结算 5 步序（open→authorize→halt→adjudicate→close，对 Ledger 事件序的投影）。'
      + '上游（Paperclip 629281b1）settlement-sequence.ts:132-170 的 5 步序是**资源结算域**（end_session→settle_reuse→stop_transport→sync_back→release_staging_lease@finally + 一次性 takeForSettlement + decideReuse 纯判定），'
      + 'run-resource-ledger.ts:42-137 是资源三态（open→sealed→consumed）；本仓 5 步序是**记账域**（按 gov:* 事件投影），两域尚未合并 → M5+ 加固项',
    evidence: 'core/test-governance-p34.mjs', gate: 'G1/G8', rollback: 'ROUTER_GOVERNANCE=off'
  },
  P4: {
    point: 'P4', mechanism: '预算 hardstop（hard stop / reservation）', status: 'landed',
    impl: ['core/governance.mjs#BudgetBook', 'core/governance.mjs#ToolGateway.authorize', 'core/governance-p34.mjs#P4BudgetHardstop'],
    fidelity: '选项 A：BudgetBook 管 spent/limit/HALTED，本文件补 reservation（reserve→commit/release）与 guard()；'
      + '对齐面：guard() ≈ 上游 budgets.ts:256-264 hardStopReached/policyBlocks，reserve/commit ≈ budget-reservations.ts:92-190 reserveRunBudget 的「先占后扣」'
      + '；未对齐面：上游是 company+project SHARE → agent SHARE → run FOR UPDATE → 容量 → 零额行 fence（READ COMMITTED + PG 行锁，budgets.ts:1157-1216 / budget-resume-continuation.ts:215-330 exactly-once），'
      + '本仓是进程内 Map + 单进程语义 → 多进程/多 run 共享预算留 M5+',
    evidence: 'core/test-governance-p34.mjs', gate: 'G1/G8', rollback: 'ROUTER_GOVERNANCE_MODE=monitor'
  },
  P5: {
    point: 'P5', mechanism: '看门狗 / liveness', status: 'degraded',
    impl: ['core/governance.mjs#InterruptController（中断原语，可作 liveness 现场）', 'core/lease.mjs（心跳/过期，C1 已落地）'],
    rule: 'alma/skills/watchdog-liveness/SKILL.md',
    fidelity: '降级档：skill 规则 + 手工验收，不新增 tool/执行器。上游（629281b1）active-run-watchdog/domain/policy.ts:24-92 的「静默起点优先级 + 四级判定 + 抑制优先级 + 同 run 终态证据」与 liveness.ts/ready.ts 探针**未实作** → M5+ 完整重写',
    evidence: 'docs/deployment-checklist.md#手工验收', gate: 'G3', rollback: '删 skill 规则'
  },
  C3: {
    point: 'C3', mechanism: '宿主验收闸（verification_command / previous_delivery_hash）', status: 'degraded',
    impl: ['core/dispatch-contract.mjs（previous_delivery_hash 槽已预留）', 'core/verified-loop.mjs（R1 只看退出码）'],
    rule: 'alma/skills/host-acceptance-gate/SKILL.md',
    fidelity: '降级档：skill 规则 + 手工验收；哈希槽沿用 C5 模板，不新增执行器。上游（51525c6）executor.rs:3246-3331 verify_task_acceptance（空命令=未验证）、:3324-3350 零测试判失败、:3970-3990 交付哈希的**宿主自动执行**未实作 → M5+',
    evidence: 'docs/deployment-checklist.md#手工验收', gate: 'G3', rollback: '删 skill 规则'
  },
  R5: {
    point: 'R5', mechanism: '预算阶梯 / ladderWindow 终封', status: 'degraded',
    impl: ['core/governance.mjs#BudgetBook.topUp（阶梯补额原语）', 'scripts/r5_seal_probe.mjs（终封探针）'],
    rule: 'alma/skills/budget-ladder/SKILL.md',
    fidelity: '降级档：skill 规则 + 手工验收；阶梯补额沿用 BudgetBook.topUp。上游（2d4180f）cost/budget.ts:8-24 的 LEVELS 1.0/0.9/0.75/0.5 与 isRaised 只升阶、budget-file.ts ladderWindow（最小额同额短周期）**未实作** → M5+',
    evidence: 'docs/deployment-checklist.md#手工验收', gate: 'G3', rollback: '删 skill 规则'
  },
  C1: {
    point: 'C1', mechanism: '租约心跳（M3 已落地）', status: 'reused',
    impl: ['core/lease.mjs'], fidelity: 'M3 落地件；M4 随派发面迁移挂到原生执行器侧', evidence: 'core/test-lease.mjs', gate: 'G1/G8'
  },
  P1: {
    point: 'P1', mechanism: '准入 15 错误码（含 BUDGET_EXHAUSTED）', status: 'reused',
    impl: ['core/admission.mjs', 'core/tool-contract.mjs#P1_ERROR_CODES'],
    fidelity: 'M2 落地件；ADMISSION_DENIED_BUDGET_EXHAUSTED 与 P4 hardstop 共用语义', evidence: 'core/test-admission.mjs', gate: 'G1/G8'
  }
});

/** 映射表自检：P3/P4/P5/C3/R5 必须在册，且 P3/P4 已落地（不可裁）。 */
export function assertPointMap(map = GOVERNANCE_POINT_MAP) {
  const problems = [];
  for (const point of ['P3', 'P4', 'P5', 'C3', 'R5']) {
    if (!map[point]) problems.push(`映射缺 ${point}`);
  }
  for (const point of ['P3', 'P4']) {
    if (map[point] && map[point].status !== 'landed') problems.push(`${point} 在 M4 不可裁，状态必须 landed（当前 ${map[point].status}）`);
  }
  for (const point of ['P5', 'C3', 'R5']) {
    if (map[point] && !map[point].rule) problems.push(`${point} 走降级档，必须有 skill 规则落点`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Router 侧收口：把 ToolGateway 绑成 callTool 期待的 `ctx.governance` 形状。
 * run 维度 = 有 task_id 就按任务（task:T1），否则按调用者（caller:xxx）；首次见到即开簿（上限由 BudgetBook 决定）。
 * monitor 下永不拦，只记账；enforce 下无批准 token 真拒绝——两档都不改工具实现。
 */
export function bindRouterGovernance({ gateway, board = null, logger = () => {} } = {}) {
  if (!gateway || typeof gateway.bindRun !== 'function') throw new Error('bindRouterGovernance 需要 ToolGateway');
  const binds = new Map();
  const runOf = ({ caller, args }) => {
    const taskId = args && args.task_id != null ? String(args.task_id) : null;
    return { runId: taskId ? `task:${taskId}` : `caller:${caller}`, taskId };
  };
  const bindFor = (runId, taskId) => {
    let bind = binds.get(runId);
    if (bind) return bind;
    if (!gateway.budgets.get(runId)) gateway.openRun({ runId, taskId, budget: Infinity });
    bind = gateway.bindRun({ runId, taskId });
    binds.set(runId, bind);
    return bind;
  };
  return {
    mode: gateway.mode,
    gateway,
    bindFor,
    guardToolCall(call = {}) {
      const { runId, taskId } = runOf(call);
      return bindFor(runId, taskId).guardToolCall(call);
    },
    recordToolCall(call = {}) {
      const { runId, taskId } = runOf(call);
      return bindFor(runId, taskId).recordToolCall(call);
    },
    /** 预算耗尽硬停时的现场处置（enforce 才会触发）：任务落 failed + 交人工裁决。 */
    haltTask({ taskId, reason }) {
      if (!board || taskId == null) return null;
      try {
        return board.updateTask(String(taskId), { status: 'failed', result: `governance halted: ${reason}` }, 'governance');
      } catch (e) {
        logger(`[governance] haltTask 失败（fail-open）: ${e?.message || e}`);
        return null;
      }
    },
    settle: () => gateway.settle(),
    snapshot: () => gateway.snapshot(),
    runs: () => gateway.budgets.list()
  };
}

export { DEFAULT_COSTS, GovernanceDeniedError };
