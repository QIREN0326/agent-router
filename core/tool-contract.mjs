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

/**
 * P3 结算账本工具形状（M4 扩展位，**未转正**）。
 * 口径：M4 先把 P3/P4 的对外形状按「只增不改」塞进 reserved 段，实作就地接 `core/governance-p34.mjs`
 * （Ledger 结算投影）。要真正进 `core/tools.mjs` 的冻结面 = 动 G7 签名门，必须走「快照更新签字」。
 */
export const P3_TOOL_PLACEHOLDERS = Object.freeze([
  {
    name: 'settle_run', status: 'reserved', point: 'P3',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: '要结算收口的 run（task:<id> 或 caller:<name>）' },
        state: { type: 'string', description: '可选。run 的最终状态（缺省 CLOSED）' },
        note: { type: 'string', description: '可选。结算备注（落 settle:close 行）' }
      },
      required: ['run_id']
    },
    note: 'M4 扩展位：结算 5 步序收口（open→authorize→halt→adjudicate→close），实作见 core/governance-p34.mjs'
  },
  {
    name: 'read_settlement', status: 'reserved', point: 'P3',
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string', description: '要读取算单的 run' } },
      required: ['run_id']
    },
    note: 'M4 扩展位：读结算单（5 步序投影 + 计费合计 + order_ok）'
  }
]);

/**
 * P4 预算 hardstop 工具形状（M4 扩展位，**未转正**）。
 * 实作就地接 `core/governance.mjs#BudgetBook` + `core/governance-p34.mjs#P4BudgetHardstop`
 * （reservation → commit/release；enforce 耗尽硬停，monitor 只记）。
 */
export const P4_TOOL_PLACEHOLDERS = Object.freeze([
  {
    name: 'reserve_budget', status: 'reserved', point: 'P4',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        units: { type: 'number', description: '要预留的额度（0 起）' },
        purpose: { type: 'string', description: '可选。用途标签（缺省 call）' }
      },
      required: ['run_id', 'units']
    },
    note: 'M4 扩展位：先预留后提交（并发下不看陈旧余额），enforce 下余额不足直接 hardstop'
  },
  {
    name: 'read_budget', status: 'reserved', point: 'P4',
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string' } },
      required: ['run_id']
    },
    note: 'M4 扩展位：读对账单（limit/spent/held/available/state + 终态 HALTED 原因）'
  }
]);

/** 快照里的 reserved 段（G7 逐字节比对）。 */
export function reservedContract() {
  return {
    p1_error_codes: [...P1_ERROR_CODES],
    c4_tool_placeholders: C4_TOOL_PLACEHOLDERS.map(t => ({ ...t, receipt_levels: [...t.receipt_levels] })),
    p3_tool_placeholders: P3_TOOL_PLACEHOLDERS.map(t => ({ ...t, inputSchema: { ...t.inputSchema } })),
    p4_tool_placeholders: P4_TOOL_PLACEHOLDERS.map(t => ({ ...t, inputSchema: { ...t.inputSchema } }))
  };
}
