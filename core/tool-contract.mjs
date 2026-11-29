// 工具面契约的**预留位**（M1 冻结，只增不改）。
// Alma original；15 个准入错误码的语义来源是 Paperclip 的「facts→decision 纯函数 + typed error codes」机制
// （paperclip@629281b1 server/src/modules/execution-admission/**，MIT），M2 落地 P1 时按原文件逐条校准，
// 只允许「改注释、补位」，不允许改已有码字面量——改字面量 = G7 红 = 回滚该改动。
//
// 本文件不参与运行时判定：它只是 schema 快照里的 reserved 段，供 MCP 契约与 M2 实现对齐。

/** P1 准入 15 错误码（M1 预留，M2 落地时逐条对齐上游实现）。 */
export const P1_ERROR_CODES = Object.freeze([
  'ADMISSION_DENIED_UNKNOWN_TASK',
  'ADMISSION_DENIED_UNKNOWN_ASSIGNEE',
  'ADMISSION_DENIED_ROSTER_MISMATCH',
  'ADMISSION_DENIED_TASK_NOT_PENDING',
  'ADMISSION_DENIED_DEPENDENCY_UNMET',
  'ADMISSION_DENIED_DEPENDENCY_FAILED',
  'ADMISSION_DENIED_CONCURRENCY_EXCEEDED',
  'ADMISSION_DENIED_PERMISSION_CEILING',
  'ADMISSION_DENIED_GUARD_BLOCKED',
  'ADMISSION_DENIED_BUDGET_EXHAUSTED',
  'ADMISSION_DENIED_LEASE_HELD',
  'ADMISSION_DENIED_WORKSPACE_DIRTY',
  'ADMISSION_DENIED_PLAN_GRAPH_INVALID',
  'ADMISSION_DENIED_VERIFICATION_MISSING',
  'ADMISSION_DENIED_IDEMPOTENCY_DUPLICATE'
]);

/** C4 单例 stdio 会话 MCP 三工具占位（M2 实作；名字与回执分级先冻结）。 */
export const C4_TOOL_PLACEHOLDERS = Object.freeze([
  { name: 'open_session', status: 'reserved', receipt_levels: ['accepted', 'progress', 'terminal'], note: 'M2：单例 stdio 会话开启（复用已有会话，不重开进程）' },
  { name: 'send_session', status: 'reserved', receipt_levels: ['accepted', 'progress', 'terminal'], note: 'M2：向会话投递一轮输入并回三级回执' },
  { name: 'close_session', status: 'reserved', receipt_levels: ['accepted', 'terminal'], note: 'M2：关闭会话并落终态回执' }
]);

/** 快照里的 reserved 段（G7 逐字节比对）。 */
export function reservedContract() {
  return {
    p1_error_codes: [...P1_ERROR_CODES],
    c4_tool_placeholders: C4_TOOL_PLACEHOLDERS.map(t => ({ ...t, receipt_levels: [...t.receipt_levels] }))
  };
}
