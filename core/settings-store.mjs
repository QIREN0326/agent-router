// OWNER: FACTORY
// R5 settings 页的数据层：每成员「模型/路由档位」下拉，读写通。
// 后端：一次性 PG（router_settings 表单行 JSONB）优先；无 client / 连接失败 → 进程内存（backend='memory'，响应里注明）。
// 校验失败抛 HumanError（原因 + 修复指引），HTTP 层直接回 400 人话。
import { HumanError, explainError } from './humanize.mjs';

// 本 fork 实际可执行的档位（与 provider-registry-v2 的 STRATEGY_ROUTES / R4 三臂对齐；不做虚构模型名）
export const SETTING_CATALOG = Object.freeze([
  'inherit',
  'local-code',
  'local-page',
  'local-quick',
  'local-review',
  'local-default',
  'dispatch',
  'direct'
]);
export const DEFAULT_PROFILE = 'inherit';
const TABLE = 'router_settings';

const human = (code, title, summary, cause, fix) => new HumanError({ code, title, summary, message: `${summary}${cause ? '（原因：' + cause + '）' : ''}`, cause, fix, retryable: true, human: true });

export class SettingsStore {
  constructor({ client = null, seats = [], catalog = SETTING_CATALOG, now = () => new Date().toISOString() } = {}) {
    this.client = client;
    this.seats = [...new Set(seats.map(String))];
    this.catalog = [...catalog];
    this.now = now;
    this.memory = { seats: Object.fromEntries(this.seats.map(s => [s, DEFAULT_PROFILE])), updatedAt: null, updatedBy: null };
    this.backend = client ? 'pg' : 'memory';
    this.schemaReady = false;
    this.degradedReason = null;
  }

  #defaults() { return Object.fromEntries(this.seats.map(s => [s, DEFAULT_PROFILE])); }

  async #ready() {
    if (!this.client) return false;
    if (this.schemaReady) return true;
    try {
      await this.client.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_by TEXT
      )`);
      this.schemaReady = true;
      return true;
    } catch (e) {
      this.backend = 'memory';
      this.degradedReason = String(e?.message || e).slice(0, 200);
      return false;
    }
  }

  async read() {
    const out = { ok: true, backend: this.backend, catalog: this.catalog, seats: this.#defaults(), updated_at: null, updated_by: null };
    if (!(await this.#ready())) {
      out.backend = this.backend;
      Object.assign(out.seats, this.memory.seats);
      out.updated_at = this.memory.updatedAt;
      out.updated_by = this.memory.updatedBy;
      if (this.degradedReason) out.degraded_reason = this.degradedReason;
      return out;
    }
    try {
      const { rows } = await this.client.query(`SELECT value, updated_at, updated_by FROM ${TABLE} WHERE key='seats'`);
      if (rows[0]) {
        const stored = rows[0].value || {};
        for (const [k, v] of Object.entries(stored)) if (this.seats.includes(k) && this.catalog.includes(v)) out.seats[k] = v;
        out.updated_at = rows[0].updated_at;
        out.updated_by = rows[0].updated_by;
      }
      return out;
    } catch (e) {
      this.backend = 'memory';
      this.degradedReason = String(e?.message || e).slice(0, 200);
      out.backend = 'memory';
      out.degraded_reason = this.degradedReason;
      Object.assign(out.seats, this.memory.seats);
      return out;
    }
  }

  validate(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw human('SETTINGS_BAD_BODY', '请求格式不对', 'settings 写入体必须是 {"seats":{成员:档位}} 对象', '收到数组或空值', ['按示例提交：{"seats":{"kilo":"local-code"}}', '只改 seats 字段，不要带其它顶层键']);
    }
    const seats = payload.seats;
    if (!seats || typeof seats !== 'object' || Array.isArray(seats)) {
      throw human('SETTINGS_NO_SEATS', '缺少 seats 字段', '没有找到要保存的成员设置', 'seats 缺失或不是对象', ['提交 {"seats":{"<成员>":"<档位>"}}', `可用成员：${this.seats.join(', ')}`]);
    }
    const unknown = Object.keys(seats).filter(s => !this.seats.includes(s));
    if (unknown.length) {
      throw human('SETTINGS_UNKNOWN_SEAT', '成员名不存在', `不认识成员：${unknown.join(', ')}`, '成员不在 seats 名单（agent-providers.json）', [`可用成员：${this.seats.join(', ')}`, '新增成员先改 agent-providers.json 的 seats 与 groups，再刷新本页']);
    }
    const bad = Object.entries(seats).filter(([, v]) => !this.catalog.includes(v));
    if (bad.length) {
      throw human('SETTINGS_BAD_PROFILE', '档位不在可选列表', `不支持的档位：${bad.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}`, '档位必须来自下拉列表', [`可选档位：${this.catalog.join(', ')}`, '从页面下拉里选，别手填']);
    }
    return Object.fromEntries(Object.entries(seats).map(([k, v]) => [k, String(v)]));
  }

  async write(payload = {}, { by = 'panel' } = {}) {
    const patch = this.validate(payload);
    const current = await this.read();
    const next = { ...current.seats, ...patch };
    const at = this.now();
    if (!(await this.#ready())) {
      this.memory = { seats: next, updatedAt: at, updatedBy: by };
      return { ok: true, backend: 'memory', seats: next, updated_at: at, updated_by: by };
    }
    try {
      await this.client.query(
        `INSERT INTO ${TABLE} (key, value, updated_at, updated_by) VALUES ('seats', $1::jsonb, now(), $2)
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now(), updated_by=EXCLUDED.updated_by`,
        [JSON.stringify(next), by]);
      return { ok: true, backend: 'pg', seats: next, updated_at: at, updated_by: by };
    } catch (e) {
      this.backend = 'memory';
      this.degradedReason = String(e?.message || e).slice(0, 200);
      this.memory = { seats: next, updatedAt: at, updatedBy: by };
      return { ok: true, backend: 'memory', seats: next, updated_at: at, updated_by: by, degraded_reason: this.degradedReason };
    }
  }
}

export { explainError };
