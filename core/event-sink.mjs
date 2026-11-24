// R-02 · Router → n8n 事件总线（单向 fire-and-forget，fail-open）
// 约定：
//   - env ROUTER_EVENT_SINK 未设 => 完全不发，零行为变化（不读网、不建定时器）
//   - 发送失败 / 超时(5s) => 只记 stderr，绝不抛错、绝不阻断调度与事件落库
//   - 出站 payload 只含 ticket / event_type / payload / ts，且递归脱敏 key·口令·token
const DEFAULT_TIMEOUT_MS = 5000;
const REDACT_KEYS = /(api[_-]?key|secret|passw(or)?d|token|authorization|cookie|credential)/i;
const isSensitiveKey = k => k.toLowerCase() === 'key' || REDACT_KEYS.test(k);
const MAX_BODY_BYTES = 16000;

function redact(value, depth = 0) {
  if (depth > 6) return '[depth-limit]';
  if (value == null) return value;
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 4000) return value.slice(0, 4000) + '…';
  return value;
}

/** 出站信封：纯数据形状，调用方/测试可断言 */
export function buildEnvelope({ ticket = null, event_type = null, payload = null } = {}) {
  return {
    ticket: ticket == null ? null : String(ticket),
    event_type: event_type == null ? null : String(event_type),
    payload: redact(payload),
    ts: new Date().toISOString()
  };
}

/**
 * 推送一条事件到总线。
 * 永不抛错；返回 {ok:true|false|skipped, ...} 便于测试断言。
 */
export async function emitToBus(
  { ticket = null, event_type = null, payload = null } = {},
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, logger = console.error } = {}
) {
  const url = env?.ROUTER_EVENT_SINK;
  if (!url) return { ok: false, skipped: true, reason: 'ROUTER_EVENT_SINK 未设置' };
  if (typeof fetchImpl !== 'function') {
    logger('[event-sink] 无 fetch 实现，跳过（fail-open）');
    return { ok: false, skipped: true, reason: 'fetch 不可用' };
  }
  const body = JSON.stringify(buildEnvelope({ ticket, event_type, payload }));
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    return { ok: false, skipped: true, reason: `payload 超限 ${MAX_BODY_BYTES}B` };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body,
      signal: controller.signal
    });
    if (!res || !res.ok) {
      logger(`[event-sink] 总线非 2xx（fail-open）: ${res?.status ?? 'no-response'} ticket=${ticket} type=${event_type}`);
      return { ok: false, status: res?.status ?? null };
    }
    return { ok: true, status: res.status };
  } catch (e) {
    logger(`[event-sink] 发送失败（fail-open）: ${e?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : e?.message || e} ticket=${ticket} type=${event_type}`);
    return { ok: false, error: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}
