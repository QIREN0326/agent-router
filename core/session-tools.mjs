// C4 · 单例 stdio 会话 MCP 三工具 + 三级回执（M2）。
// Derived from 2af6f3f5d4 src-tauri/src/session_mcp.rs (MIT); rewritten for Alma.
//
// 机制来源语义（对照 51525c6）：stdio 会话工具面（run_stdio/serve_tools）、
// 回执分级查证（message_receipts::lookup 的 stage）、幂等投递（「相同请求不会重复发送」）、
// 身份绑定防伪冒（check_sender）。
//
// Alma 映射：单例会话复用（open 不重开进程）；回执三级 = accepted（受理）/ progress（进展）/ terminal（终态），
// 三级回执映射 Alma 线程消息阶段；schema 预留位已冻结于 core/tool-contract.mjs（C4_TOOL_PLACEHOLDERS）。
// 开关：ROUTER_MCP_SESSION=1 才把三工具挂进 MCP 工具面（MCP feature flag 回滚 = 关闭回旧工具面）。
import crypto from 'node:crypto';

/** 回执级别（冻结）。 */
export const RECEIPT_LEVELS = Object.freeze(['accepted', 'progress', 'terminal']);

/** 会话 MCP 开关：ROUTER_MCP_SESSION=1/on/true。 */
export function sessionToolsEnabled(env = process.env) {
  const raw = String(env.ROUTER_MCP_SESSION ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'on' || raw === 'true';
}

const receipt = (level, sessionId, note, extra = {}) => ({
  level, session_id: sessionId, at: new Date().toISOString(), note, ...extra
});

/**
 * 会话注册表（进程内单例）：同一 session_id 复用同一会话（open 幂等）。
 * 处理器 handler(input, session) 可注入（默认 echo）；三级回执全部落 receipts 账。
 */
export function createSessionRegistry({ handler = null, clock = () => new Date() } = {}) {
  const sessions = new Map(); // session_id → { id, created_at, status, receipts[], history[] }

  const record = (session, level, note, extra) => {
    const r = receipt(level, session.id, note, extra);
    session.receipts.push(r);
    return r;
  };

  const tools = {
    open_session: {
      description: 'Open (or reuse) the singleton stdio session. Idempotent: an existing session is returned with reused=true. Receipt: accepted.',
      inputSchema: {
        type: 'object',
        properties: { session_id: { type: 'string', description: 'Optional. Reuse an existing session by id.' } }
      },
      call: (caller, args = {}) => {
        const wanted = args.session_id ? String(args.session_id) : null;
        if (wanted && sessions.has(wanted)) {
          const s = sessions.get(wanted);
          return { session_id: s.id, reused: true, status: s.status, receipt: record(s, 'accepted', `reused by ${caller}`) };
        }
        const id = wanted || `sess-${crypto.randomBytes(4).toString('hex')}`;
        const session = { id, created_at: clock().toISOString(), status: 'open', receipts: [], history: [], owner: caller };
        sessions.set(id, session);
        return { session_id: id, reused: false, status: session.status, receipt: record(session, 'accepted', `opened by ${caller}`) };
      }
    },
    send_session: {
      description: 'Send one round of input to the session. Receipts walk the three levels: accepted (受理) → progress (进展) → terminal (终态). Idempotent by idempotency_key.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          input: { type: 'string' },
          idempotency_key: { type: 'string', description: 'Optional. Duplicate keys return the original receipts (no double delivery).' }
        },
        required: ['session_id', 'input']
      },
      call: (caller, args = {}) => {
        const s = sessions.get(String(args.session_id || ''));
        if (!s) return { error: `session ${args.session_id} not found` };
        if (s.status !== 'open') return { error: `session ${s.id} is ${s.status}` };
        const key = args.idempotency_key ? String(args.idempotency_key) : null;
        if (key && s.history.some(h => h.idempotency_key === key)) {
          const prior = s.history.find(h => h.idempotency_key === key);
          return { session_id: s.id, deduped: true, output: prior.output, receipts: prior.receipts };
        }
        const accepted = record(s, 'accepted', 'input accepted');
        let output;
        try {
          output = handler ? handler(args.input, s, caller) : `echo: ${args.input}`;
        } catch (e) {
          const terminal = record(s, 'terminal', `failed: ${e.message}`, { ok: false });
          return { session_id: s.id, error: String(e.message || e), receipts: [accepted, terminal] };
        }
        const progress = record(s, 'progress', 'processing done');
        const terminal = record(s, 'terminal', 'round finished', { ok: true });
        const entry = { idempotency_key: key, input: args.input, output, receipts: [accepted, progress, terminal], at: clock().toISOString() };
        s.history.push(entry);
        return { session_id: s.id, deduped: false, output, receipts: entry.receipts };
      }
    },
    close_session: {
      description: 'Close the session and land the terminal receipt. Receipts: accepted → terminal.',
      inputSchema: { type: 'object', properties: { session_id: { type: 'string' } }, required: ['session_id'] },
      call: (caller, args = {}) => {
        const s = sessions.get(String(args.session_id || ''));
        if (!s) return { error: `session ${args.session_id} not found` };
        const accepted = record(s, 'accepted', 'close accepted');
        s.status = 'closed';
        const terminal = record(s, 'terminal', `closed by ${caller}`, { ok: true });
        return { session_id: s.id, status: s.status, receipts: [accepted, terminal] };
      }
    }
  };

  return {
    tools,
    get size() { return sessions.size; },
    session: id => sessions.get(id) || null
  };
}
