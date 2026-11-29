// OWNER: FACTORY
// L2 生产接线：把 R4 的 IntelRouter（意图 + affinity + bandit）与 R5 的 RunStore / SettingsStore
// 接到 router.mjs 的生产派发路径上。
//
// 设计口径（与 spec_l2_wireup_20261124 §内容 一致）：
// - 默认后端＝内存（纯文件系统，零 PG 依赖）；PG 后端由既有 BoardPg.client 注入，不硬编码连接串。
// - 校准门沿用 R4：只有 dispatch 转正（enabled:true），local / direct / ext-cowork 保持 enabled:false。
// - 选臂是「建议 + 记账」：applied=false 的臂（未校准）不改变实际派发（assignee 仍由主代理决定），
//   只为后续校准留证据；applied=true（有已校准臂可用）时同样不改派发，只记录建议臂。
// - **全链 fail-open**：接线任何异常都不影响既有派发行为（begin() 返回 null，end() 静默跳过）。
import fs from 'node:fs';
import path from 'node:path';
import { ArmRegistry, IntelRouter, classifyIntent, makeRng, hashSeed } from './intel.mjs';
import { RunStore } from './run-store.mjs';
import { SettingsStore } from './settings-store.mjs';

/** R4 校准结果固化的臂清单（闸门值，本文件不复算统计）。 */
export const L2_ARMS = Object.freeze([
  { id: 'dispatch', kind: 'dispatch', description: '派单执行臂（本地 CLI 席位直调；R4 闸门值沿用历史标定：Wilson 下界 0.512 > 基线 0.439+0.02）', enabled: true, calibrated: true },
  { id: 'local', kind: 'local', description: '本地 CLI 席位（R4 保持关闭：ci-not-separated）', enabled: false, calibrated: false },
  { id: 'direct', kind: 'direct', description: '直连 provider（R4 保持关闭：below-baseline）', enabled: false, calibrated: false },
  { id: 'ext-cowork', kind: 'external', description: 'ext-cowork（R4 保持关闭：insufficient-trials）', enabled: false, calibrated: false }
]);

/** 席位 → 执行臂（用于把实际执行者映射到 R4 的臂空间）。
 *  M1 起 herdr 席位已退役：不再有 pane 执行臂；codex = 直连 provider，其余 = 本地 CLI。 */
export function armOfSeat(seat) {
  if (seat === 'codex') return 'direct';
  return 'local';
}

export class L2Wireup {
  /**
   * @param {object} opts
   * @param {string} opts.root      run 数据根目录（如 <runDir>/runs）
   * @param {string[]} opts.seats   席位名（与 router 的 agentNames 一致）
   * @param {object|null} opts.pgClient  既有 PG 客户端（BoardPg.client）；null = 纯内存
   */
  constructor({ root, seats = [], pgClient = null } = {}) {
    if (!root) throw new Error('L2Wireup 需要 root');
    this.root = path.resolve(root);
    this.seats = [...new Set(seats.map(String))];
    this.arms = new ArmRegistry({ arms: L2_ARMS });
    this.intel = new IntelRouter({ arms: this.arms, rng: makeRng(hashSeed('l2-wireup')) });
    this.runs = new RunStore({ root: this.root });
    this.settings = new SettingsStore({ seats: this.seats, client: pgClient || null });
    this.enabled = true;
    this.errors = [];
  }

  gate() { return this.arms.gate(); }

  #note(where, e) {
    const row = { at: new Date().toISOString(), where, error: String(e?.message || e).slice(0, 200) };
    this.errors.push(row);
    if (this.errors.length <= 5) console.error(`[l2] ${where} 失败（fail-open）: ${row.error}`);
  }

  #newRunId(taskId, round) {
    const base = `${String(taskId || 'task').replace(/[^\w.-]/g, '_')}-r${round}`;
    let id = base;
    let n = 1;
    while (this.runs.get(id)) id = `${base}-${++n}`;
    return id;
  }

  /** 派发前：分类意图 → 选臂 → 落 run（含 settings 快照）。返回 ctx 或 null（fail-open）。 */
  async begin({ task = {}, agentName = '', round = 0, prompt = '' } = {}) {
    if (!this.enabled) return null;
    try {
      const runId = this.#newRunId(task.id, round);
      const text = `${task.title || ''} ${task.spec || ''} ${prompt || ''}`.trim();
      const cls = classifyIntent(text || 'general');
      const seatArm = armOfSeat(agentName);
      const eligible = this.arms.eligible().map(a => a.id);
      const applied = eligible.length > 0;
      const settings = await this.settings.read();
      this.runs.create({
        id: runId,
        title: task.title || runId,
        owner: task.created_by || 'manager',
        state: 'running',
        meta: { intent: cls.intent, seat: agentName, seat_arm: seatArm, gate_applied: applied, settings_backend: settings.backend }
      });
      // 有已校准臂时在“闸门内”选臂；否则把本次实际执行臂作为候选记录「建议值」（applied=false，不改派发）
      const routed = this.intel.route({
        orderId: runId,
        task: text,
        session: task.created_by || 'manager',
        candidates: applied ? eligible : [seatArm]
      });
      this.runs.appendEvent(runId, { type: 'intent', payload: { intent: cls.intent, confidence: cls.confidence, classifier: cls.classifier, matched: cls.matched.slice(0, 5) } });
      this.runs.appendEvent(runId, { type: 'route', payload: { arm: routed.chosenArm, seat_arm: seatArm, candidates: routed.candidates, mode: routed.reason?.mode || null, applied, gate: this.arms.gate() } });
      this.runs.appendEvent(runId, { type: 'dispatch', payload: { agent: agentName, round, settings_backend: settings.backend, seats: settings.seats } });
      return { runId, orderId: runId, intent: routed.intent, arm: routed.chosenArm, seatArm, applied, session: task.created_by || 'manager', candidates: routed.candidates, startedAt: Date.now() };
    } catch (e) { this.#note('begin', e); return null; }
  }

  /** 终态回写：session_end → observe（bandit/affinity）→ run 终态 → terminal 事件。 */
  async end(ctx, { status = 'done', result = '', error = null } = {}) {
    if (!ctx) return null;
    try {
      const latencyMs = Date.now() - (ctx.startedAt || Date.now());
      const win = status === 'done';
      this.runs.appendEvent(ctx.runId, { type: 'session_end', payload: { status, error, latencyMs, chars: String(result || '').length } });
      this.intel.observe({ orderId: ctx.orderId, intent: ctx.intent, arm: ctx.arm, win, latencyMs, session: ctx.session, candidates: ctx.candidates });
      const state = win ? 'done' : (status === 'blocked' ? 'blocked' : 'failed');
      const prev = this.runs.get(ctx.runId);
      this.runs.update(ctx.runId, { state, meta: { ...(prev?.meta || {}), win, latency_ms: latencyMs } }, { runId: ctx.runId });
      this.runs.appendEvent(ctx.runId, { type: 'terminal', payload: { state, win, latency_ms: latencyMs } });
      return { runId: ctx.runId, state, win, latencyMs };
    } catch (e) { this.#note('end', e); return null; }
  }
}

/** 工厂：构造失败也返回 null（router 侧永不因接线挂掉）。 */
export function createL2Wireup(opts) {
  try { return new L2Wireup(opts); } catch (e) { console.error(`[l2] 接线初始化失败（fail-open）: ${e?.message || e}`); return null; }
}

export { classifyIntent };
