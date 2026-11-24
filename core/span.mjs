// Phase5 · Span 追踪：每次派发写一行 JSONL（11 字段，input/output 只存引用或 ≤4000 截断摘要）。
// 写盘失败 fail-open（stderr 告警，不影响派发）。
import fs from 'node:fs';
import path from 'node:path';

export const SPAN_FIELDS = Object.freeze([
  'span_id', 'ticket', 'agent', 'parent', 'input_ref', 'output_ref',
  'ms', 'ok', 'summary', 'verdict', 'depth'
]);

export const SPAN_LIMIT = 4000;
export const DEFAULT_SPAN_PATH = 'D:/HermesData/cache/lv3_work/router_spans.jsonl';

const open = new Map(); // span_id -> { ticket, agent, parent, input_ref, depth, startedAt }
let seq = 0;

export function spanPath() {
  return process.env.ROUTER_SPAN_PATH || DEFAULT_SPAN_PATH;
}

/** 引用或截断：禁止全文入 span */
export function toRef(value, ref = null) {
  if (ref) return String(ref);
  if (value == null) return null;
  const s = String(value);
  return s.length > SPAN_LIMIT ? `${s.slice(0, SPAN_LIMIT)}…[truncated ${s.length}]` : s;
}

/** 开 span：span_id = ticket + seq（如 T7:s1） */
export function openSpan({ ticket, agent, parent = null, input = null, inputRef = null, depth = 0 } = {}) {
  const id = `${ticket ?? 'unknown'}:s${++seq}`;
  open.set(id, {
    ticket: ticket ?? null,
    agent: agent ?? null,
    parent: parent ?? null,
    input_ref: toRef(input, inputRef),
    depth: Number(depth) || 0,
    startedAt: Date.now()
  });
  return id;
}

/**
 * 关 span：补 output_ref/ms/ok/summary/verdict 后追加一行。
 * span_id 不存在也能写（按传入值兜底），保证不丢记录。
 */
export function closeSpan({ span_id, ok = true, summary = '', ms = null, verdict = null, output = null, outputRef = null } = {}) {
  const rec = open.get(span_id) || { ticket: null, agent: null, parent: null, input_ref: null, depth: 0, startedAt: Date.now() };
  open.delete(span_id);
  const line = {
    span_id: span_id ?? null,
    ticket: rec.ticket,
    agent: rec.agent,
    parent: rec.parent,
    input_ref: rec.input_ref,
    output_ref: toRef(output, outputRef),
    ms: ms == null ? Date.now() - rec.startedAt : Number(ms),
    ok: !!ok,
    summary: toRef(summary),
    verdict: verdict ?? (ok ? 'OK' : 'FAIL'),
    depth: rec.depth
  };
  try {
    const file = spanPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(line) + '\n');
  } catch (e) {
    try { process.stderr.write(`[span] 写盘失败（fail-open）: ${e?.message || e}\n`); } catch {}
  }
  return line;
}

/** 只读：读最近 N 行（状态页/调试用；不修改文件） */
export function readSpans(limit = 200) {
  try {
    const file = spanPath();
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
