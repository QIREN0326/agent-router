// OWNER: FACTORY
// R4 智能层（2 盒）：
//   ① 意图路由 + affinity：规则分类器（确定性、可复算、零延迟/零密钥依赖；模型分类器可注入替换）
//      → 席位/端点选择；同意图粘滞（win 记住、fail 清除并短期降权）。
//   ② bandit/SONA：≥3 臂（local 席位 / dispatch / direct），UCB1 选择 + 胜率账本；
//      执行拓扑落库；校准门（Wilson 下界 > 基线 + margin 才 enabled=true，未达标默认关闭）。
//
// 关键约束：
//   - 所有随机性走可注入 rng（默认 mulberry32），校准实验可复算；
//   - 臂默认 {enabled:false, calibrated:false}（校准前不转正）；测量期显式临时开启核心臂；
//   - 胜率/置信区间/显著性口径固定：Wilson 95% CI、单侧 z 检验、McNemar 精确检验、bootstrap 配对 CI。
import crypto from 'node:crypto';

export const INTENT_CLASSES = Object.freeze(['code', 'page', 'review', 'quick', 'general']);

// 规则表：命中计分（长词权重高），平局按 INTENT_CLASSES 顺序优先级
export const INTENT_KEYWORDS = Object.freeze({
  code: ['写代码', '改代码', '修 bug', '修复', '重构', '实现', '接口', '函数', '报错', '异常', '测试', 'code', 'bug', 'debug', 'refactor', 'implement', 'api', 'compile'],
  page: ['页面', '前端', '样式', '布局', '界面', '组件', '表单', '响应式', '断点', 'ui', 'page', 'layout', 'css', 'html', 'react', 'vue'],
  review: ['评审', '审查', '复核', '验收', '审计', '质量', 'review', 'audit', 'check', 'verify'],
  quick: ['快', '简短', '一句话', '摘要', '总结', '翻译', 'quick', 'summary', 'short', 'translate'],
  general: ['计划', '方案', '调研', '分析', '设计', '文档', 'plan', 'design', 'research', 'doc']
});

const norm = s => String(s || '').toLowerCase();
const nowIso = () => new Date().toISOString();

/** 规则分类器：返回 {intent, confidence, matched, scores, classifier}。 */
export function classifyIntent(task, { keywords = INTENT_KEYWORDS } = {}) {
  const text = norm(task);
  const scores = {};
  const matched = [];
  for (const intent of INTENT_CLASSES) {
    let score = 0;
    for (const kw of keywords[intent] || []) {
      if (!kw) continue;
      const hits = text.split(kw.toLowerCase()).length - 1;
      if (hits > 0) {
        score += hits * (1 + kw.length / 10); // 长词更有区分度
        matched.push({ intent, keyword: kw, hits });
      }
    }
    scores[intent] = Number(score.toFixed(3));
  }
  let intent = 'general';
  let best = 0;
  for (const c of INTENT_CLASSES) {
    if (scores[c] > best) { best = scores[c]; intent = c; }
  }
  const total = Object.values(scores).reduce((n, v) => n + v, 0);
  return {
    intent,
    confidence: total > 0 ? Number((best / total).toFixed(3)) : 0,
    matched,
    scores,
    classifier: 'rules/v1'
  };
}

/** 确定性 rng（mulberry32），种子可复算。 */
export function makeRng(seed = 1) {
  let a = Number(seed) >>> 0;
  return function rng() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 同意图粘滞：win 记住 seat/arm，fail 清除并短期降权；TTL 过期失效。 */
export class AffinityStore {
  constructor({ ttlMs = 30 * 60 * 1000, failDemoteMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.failDemoteMs = failDemoteMs;
    this.now = now;
    this.sessions = new Map();
    this.failed = new Map();
  }

  #key(session, intent) { return `${session || 'default'}::${intent}`; }

  get(session, intent) {
    const row = this.sessions.get(this.#key(session, intent));
    if (!row) return null;
    if (this.now() - row.at > this.ttlMs) { this.sessions.delete(this.#key(session, intent)); return null; }
    if (this.demoted(row.arm)) return null;
    return { ...row };
  }

  recordWin(session, intent, arm, meta = {}) {
    this.sessions.set(this.#key(session, intent), { arm, intent, session: session || 'default', at: this.now(), wins: (this.get(session, intent)?.wins || 0) + 1, ...meta });
    this.failed.delete(arm);
    return this.get(session, intent);
  }

  recordFail(session, intent, arm) {
    this.failed.set(arm, this.now());
    const cur = this.sessions.get(this.#key(session, intent));
    if (cur && cur.arm === arm) this.sessions.delete(this.#key(session, intent));
    return null;
  }

  demoted(arm) {
    const at = this.failed.get(arm);
    if (!at) return false;
    if (this.now() - at > this.failDemoteMs) { this.failed.delete(arm); return false; }
    return true;
  }

  snapshot() {
    return { sessions: [...this.sessions.values()].map(r => ({ ...r })), failed: [...this.failed.keys()] };
  }
}

/**
 * 臂注册表：默认 {enabled:false, calibrated:false}——校准前不转正。
 * 测量期用 enableForMeasurement() 临时开启核心臂（留 reason 痕迹），ext/实验臂保持关闭。
 */
export class ArmRegistry {
  constructor({ arms = [] } = {}) {
    this.arms = new Map();
    for (const a of arms) this.register(a);
  }

  register({ id, kind = 'local', description = '', enabled = false, calibrated = false, provisional = false, cost = 1 } = {}) {
    if (!id) throw new Error('arm 需要 id');
    this.arms.set(id, { id, kind, description, enabled: !!enabled, calibrated: !!calibrated, provisional: !!provisional, cost, reason: enabled ? 'explicit' : 'uncalibrated' });
    return this.get(id);
  }

  get(id) { const a = this.arms.get(id); return a ? { ...a } : null; }
  list() { return [...this.arms.values()].map(a => ({ ...a })); }
  eligible() { return this.list().filter(a => a.enabled); }

  setEnabled(id, enabled, reason = 'manual') {
    const a = this.arms.get(id);
    if (!a) throw new Error(`未知臂 ${id}`);
    a.enabled = !!enabled;
    a.reason = String(reason);
    return { ...a };
  }

  enableForMeasurement(id, reason = 'r4-measurement') {
    const a = this.arms.get(id);
    if (!a) throw new Error(`未知臂 ${id}`);
    a.enabled = true;
    a.provisional = true;
    a.reason = String(reason);
    return { ...a };
  }

  /** 校准门：可查询的 {enabled, calibrated, reason} 清单。 */
  gate() {
    return this.list().map(a => ({ id: a.id, enabled: a.enabled, calibrated: a.calibrated, provisional: a.provisional, reason: a.reason }));
  }

  applyCalibration(results = []) {
    for (const r of results) {
      const a = this.arms.get(r.arm);
      if (!a) continue;
      a.calibrated = true;
      a.enabled = !!r.enabled;
      a.provisional = false;
      a.reason = r.enabled ? `calibrated_pass:${r.reason || 'ci>'}` : `calibrated_fail:${r.reason || 'below-baseline'}`;
    }
    return this.gate();
  }
}

/** UCB1 bandit：按 (intent, arm) 独立计数；未探索臂优先，平局用 rng 打散。 */
export class Bandit {
  constructor({ rng = makeRng(1), explore = 2 } = {}) {
    this.rng = rng;
    this.explore = explore;
    this.stats = new Map(); // `${intent}::${arm}` -> {n, wins}
  }

  key(intent, arm) { return `${intent}::${arm}`; }

  peek(intent, arm) {
    const s = this.stats.get(this.key(intent, arm));
    return s ? { ...s, rate: s.n ? s.wins / s.n : null } : { n: 0, wins: 0, rate: null };
  }

  choose({ intent, arms = [] }) {
    if (!arms.length) throw new Error('bandit.choose 需要非空 arms');
    const ids = arms.map(a => (typeof a === 'string' ? a : a.id));
    const total = ids.reduce((n, id) => n + this.peek(intent, id).n, 0);
    const unvisited = ids.filter(id => this.peek(intent, id).n === 0);
    if (unvisited.length) return unvisited[Math.floor(this.rng() * unvisited.length) % unvisited.length];
    let best = null, bestScore = -Infinity;
    for (const id of ids) {
      const s = this.peek(intent, id);
      const score = s.rate + Math.sqrt((this.explore * Math.log(total || 1)) / s.n) + this.rng() * 1e-9;
      if (score > bestScore) { bestScore = score; best = id; }
    }
    return best;
  }

  update({ intent, arm, win }) {
    const k = this.key(intent, arm);
    const s = this.stats.get(k) || { n: 0, wins: 0 };
    s.n++;
    if (win) s.wins++;
    this.stats.set(k, s);
    return { ...s, rate: s.wins / s.n };
  }

  snapshot(intents = INTENT_CLASSES, arms = null) {
    const out = {};
    for (const [k, v] of this.stats) {
      const [intent, arm] = k.split('::');
      if (!intents.includes(intent)) continue;
      if (arms && !arms.includes(arm)) continue;
      out[k] = { ...v, rate: v.n ? Number((v.wins / v.n).toFixed(4)) : null };
    }
    return out;
  }
}

/** 执行拓扑：每次路由一条（order_id 唯一），可落 PG。 */
export class TopologyRecorder {
  constructor({ store = null } = {}) { this.store = store; this.rows = []; }

  record(row = {}) {
    if (!row.orderId) throw new Error('topology 需要 orderId');
    const rec = {
      orderId: String(row.orderId), intent: row.intent || 'general', strategy: row.strategy || 'bandit',
      chosenArm: row.chosenArm || null, candidates: row.candidates || [], reason: row.reason || {},
      win: row.win === undefined ? null : row.win, latencyMs: row.latencyMs ?? null,
      seed: row.seed ?? null, at: nowIso()
    };
    const i = this.rows.findIndex(r => r.orderId === rec.orderId);
    if (i >= 0) { rec.reason = { ...this.rows[i].reason, ...rec.reason }; this.rows[i] = rec; } else this.rows.push(rec);
    if (this.store?.saveTopology) Promise.resolve().then(() => this.store.saveTopology([rec])).catch(() => {});
    return rec;
  }

  byIntent(intent) { return this.rows.filter(r => r.intent === intent); }
}

// ── 统计口径 ────────────────────────────────────────────────────────────────
export function wilson(wins, n, z = 1.96) {
  if (!n) return { rate: 0, low: 0, high: 1 };
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { rate: p, low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

const lgamma = x => {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
};

const betacf = (a, b, x) => {
  const MAXIT = 200, EPS = 3e-12, FPMIN = 1e-300;
  let qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
};

/** 正则化不完全 Beta（I_x(a,b)） */
export function betai(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** 标准正态 CDF（Abramowitz-Stegun 7.1.26，误差 < 1.5e-7）。 */
export function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

/** 单侧两项比例 z 检验：H1: p1 > p2。 */
export function twoProportionP({ wins1, n1, wins2, n2 }) {
  if (!n1 || !n2) return 1;
  const p1 = wins1 / n1, p2 = wins2 / n2;
  const pooled = (wins1 + wins2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2)) || 1e-12;
  const z = (p1 - p2) / se;
  return Number((1 - normalCdf(z)).toFixed(6));
}

/** McNemar 精确检验（单侧，b 胜 c）：p = P(X >= b | n=b+c, p=0.5)。 */
export function mcnemarExact({ b = 0, c = 0 }) {
  const n = b + c;
  if (!n) return { stat: 0, pValue: 1 };
  let p = 0;
  for (let k = b; k <= n; k++) {
    let comb = 1;
    for (let i = 0; i < k; i++) comb = (comb * (n - i)) / (i + 1);
    p += comb * Math.pow(0.5, n);
  }
  return { b, c, discordant: n, pValue: Math.min(1, p) };
}

/** 配对 bootstrap：对同一批订单的 (policyWin, baseWin) 重采样，给出 Δ 的 95% CI。 */
export function bootstrapDeltaCI(pairs = [], { iters = 4000, seed = 7 } = {}) {
  const rng = makeRng(seed);
  const n = pairs.length;
  if (!n) return { delta: 0, low: 0, high: 1 };
  const observed = pairs.reduce((s, p) => s + (Number(p.policy) - Number(p.baseline)), 0) / n;
  const deltas = [];
  for (let it = 0; it < iters; it++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const p = pairs[Math.floor(rng() * n)];
      sum += Number(p.policy) - Number(p.baseline);
    }
    deltas.push(sum / n);
  }
  deltas.sort((a, b) => a - b);
  const q = qq => deltas[Math.min(deltas.length - 1, Math.max(0, Math.floor(qq * deltas.length)))];
  return { delta: Number(observed.toFixed(4)), low: Number(q(0.025).toFixed(4)), high: Number(q(0.975).toFixed(4)) };
}

/**
 * 校准门：单臂胜率相对基线随机/轮询的可测提升。
 * 达标条件：Wilson 95% 下界 > baseline + margin（Δ>0 且区间不含 0 方向），且 trials >= minTrials。
 */
export function calibrateArm({ arm, wins, trials, baseline, margin = 0.02, minTrials = 8, alpha = 0.05, z = 1.96 } = {}) {
  const ci = wilson(wins, trials, z);
  const delta = trials ? ci.rate - baseline : 0;
  const enough = trials >= minTrials;
  const enabled = enough && ci.low > baseline + margin;
  const pValue = trials ? oneSidedBinomialAtLeast(wins, trials, baseline) : 1;
  return {
    arm, trials, wins, winRate: Number(ci.rate.toFixed(4)), baseline: Number(baseline.toFixed(4)),
    delta: Number(delta.toFixed(4)), ciLow: Number(ci.low.toFixed(4)), ciHigh: Number(ci.high.toFixed(4)),
    pValue: Number(pValue.toFixed(6)), alpha, minTrials, enoughData: enough, enabled,
    reason: !enough ? 'insufficient-trials' : (enabled ? 'ci-low>baseline+margin' : (delta > 0 ? 'ci-not-separated' : 'below-baseline'))
  };
}

/** 单侧二项检验 P(X>=wins | n, p=baseline)（用作 p 值，与 Wilson 并列留档）。 */
export function oneSidedBinomialAtLeast(wins, n, p) {
  if (!n) return 1;
  if (p <= 0) return wins > 0 ? 1 : 0;
  if (p >= 1) return wins >= n ? 1 : 0;
  let sum = 0;
  for (let k = Math.max(0, wins); k <= n; k++) {
    let comb = 1;
    for (let i = 0; i < k; i++) comb = (comb * (n - i)) / (i + 1);
    sum += comb * Math.pow(p, k) * Math.pow(1 - p, n - k);
  }
  return Math.min(1, Math.max(0, sum));
}

/** 意图路由流水线：分类 → 候选（enabled 臂）→ affinity → bandit → 观察 → 拓扑。 */
export class IntelRouter {
  constructor({ arms, bandit = null, affinity = null, topology = null, strategy = 'affinity+bandit', rng = makeRng(1) } = {}) {
    if (!(arms instanceof ArmRegistry)) throw new Error('IntelRouter 需要 ArmRegistry');
    this.arms = arms;
    this.bandit = bandit || new Bandit({ rng });
    this.affinity = affinity || new AffinityStore();
    this.topology = topology || new TopologyRecorder();
    this.strategy = strategy;
    this.orders = 0;
  }

  route({ orderId, task = '', session = 'default', intent = null, candidates = null } = {}) {
    const cls = intent ? { intent, confidence: 1, matched: [], scores: {}, classifier: 'explicit' } : classifyIntent(task);
    const pool = candidates && candidates.length ? [...new Set(candidates)] : this.arms.eligible().map(a => a.id);
    if (!pool.length) throw new Error('无可用臂（全部未校准/关闭）');
    const sticky = this.affinity.get(session, cls.intent);
    let chosen;
    let reason = { classifier: cls.classifier, confidence: cls.confidence, sticky: sticky ? sticky.arm : null, candidates: pool };
    if (sticky && pool.includes(sticky.arm)) chosen = sticky.arm;
    else chosen = this.bandit.choose({ intent: cls.intent, arms: pool });
    reason.mode = sticky && pool.includes(sticky.arm) ? 'affinity' : 'bandit';
    this.orders++;
    this.topology.record({ orderId, intent: cls.intent, strategy: this.strategy, chosenArm: chosen, candidates: pool, reason, seed: null });
    return { orderId, intent: cls.intent, confidence: cls.confidence, classifier: cls.classifier, chosenArm: chosen, candidates: pool, reason, matched: cls.matched };
  }

  observe({ orderId, intent, arm, win, latencyMs = null, session = 'default', seed = null, candidates = null } = {}) {
    this.bandit.update({ intent, arm, win });
    if (win) this.affinity.recordWin(session, intent, arm); else this.affinity.recordFail(session, intent, arm);
    const rec = this.topology.record({ orderId, intent, strategy: this.strategy, chosenArm: arm, candidates: candidates || this.arms.eligible().map(a => a.id), reason: { observed: true }, win: !!win, latencyMs, seed });
    return rec;
  }
}

/** PG 落库（拓扑 + 校准账本）；fail-open 由调用方决定。 */
export class PgIntelStore {
  constructor({ pool = null, connectionString = null } = {}) {
    if (!pool && !connectionString) throw new Error('PgIntelStore 需要 pool 或 connectionString');
    this.pool = pool;
    this.connectionString = connectionString;
  }

  async #pool() {
    if (this.pool) return this.pool;
    const pgPkg = (await import('pg')).default;
    this.pool = new pgPkg.Pool({ connectionString: this.connectionString, max: 2 });
    return this.pool;
  }

  async query(text, params = []) { return (await this.#pool()).query(text, params); }

  async applySchema() {
    await this.query(`CREATE TABLE IF NOT EXISTS router_intel_topology (
      order_id TEXT PRIMARY KEY,
      intent TEXT NOT NULL,
      strategy TEXT NOT NULL DEFAULT 'bandit',
      chosen_arm TEXT,
      candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
      reason JSONB NOT NULL DEFAULT '{}'::jsonb,
      win BOOLEAN,
      latency_ms INTEGER,
      seed BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await this.query(`CREATE INDEX IF NOT EXISTS router_intel_topology_intent_idx ON router_intel_topology (intent, chosen_arm)`);
    await this.query(`CREATE TABLE IF NOT EXISTS router_arm_calibration (
      arm TEXT PRIMARY KEY,
      trials INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      win_rate NUMERIC,
      baseline NUMERIC,
      delta NUMERIC,
      ci_low NUMERIC,
      ci_high NUMERIC,
      p_value NUMERIC,
      enabled BOOLEAN NOT NULL DEFAULT false,
      calibrated BOOLEAN NOT NULL DEFAULT false,
      reason TEXT,
      calibrated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    return { ok: true };
  }

  async saveTopology(rows = []) {
    for (const r of rows) {
      await this.query(
        `INSERT INTO router_intel_topology (order_id, intent, strategy, chosen_arm, candidates, reason, win, latency_ms, seed)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9)
         ON CONFLICT (order_id) DO UPDATE SET win=EXCLUDED.win, latency_ms=EXCLUDED.latency_ms, reason=EXCLUDED.reason`,
        [r.orderId, r.intent, r.strategy, r.chosenArm, JSON.stringify(r.candidates || []), JSON.stringify(r.reason || {}), r.win, r.latencyMs, r.seed]);
    }
    return rows.length;
  }

  async saveCalibration(results = []) {
    for (const r of results) {
      await this.query(
        `INSERT INTO router_arm_calibration (arm, trials, wins, win_rate, baseline, delta, ci_low, ci_high, p_value, enabled, calibrated, reason, calibrated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11,now())
         ON CONFLICT (arm) DO UPDATE SET trials=EXCLUDED.trials, wins=EXCLUDED.wins, win_rate=EXCLUDED.win_rate,
           baseline=EXCLUDED.baseline, delta=EXCLUDED.delta, ci_low=EXCLUDED.ci_low, ci_high=EXCLUDED.ci_high,
           p_value=EXCLUDED.p_value, enabled=EXCLUDED.enabled, calibrated=true, reason=EXCLUDED.reason, calibrated_at=now()`,
        [r.arm, r.trials, r.wins, r.winRate, r.baseline, r.delta, r.ciLow, r.ciHigh, r.pValue, r.enabled, r.reason]);
    }
    return results.length;
  }

  async readGate() {
    const { rows } = await this.query('SELECT arm, trials, wins, win_rate, baseline, delta, ci_low, ci_high, p_value, enabled, calibrated, reason FROM router_arm_calibration ORDER BY arm');
    return rows;
  }

  async readTopology(limit = 200) {
    const { rows } = await this.query('SELECT order_id, intent, chosen_arm, win, latency_ms, reason FROM router_intel_topology ORDER BY order_id LIMIT $1', [limit]);
    return rows;
  }
}

export function hashSeed(...parts) {
  return Number('0x' + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 8));
}
