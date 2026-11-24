// 权限策略垫片（Phase1-G0）：把上游散落的「永不阻塞审批」旗标收口到一处。
// 默认 gate：不向 CLI 传递任何越权旗标；仅显式 ROUTER_PERMISSION_MODE=bypass 时才恢复上游行为。
// 审计：每次决策追加一行到 D:/HermesData/cache/lv3_work/router_perm_audit.log（失败不影响主流程）。
import fs from 'node:fs';
import path from 'node:path';

const AUDIT_FILE = 'D:/HermesData/cache/lv3_work/router_perm_audit.log';

// 上游原样（仅 bypass 模式使用，供本地一次性调试）
const CLAUDE_BYPASS = ['--permission-mode', 'bypassPermissions'];
const CODEX_BYPASS = ['--dangerously-bypass-approvals-and-sandbox'];
const ZCODE_BYPASS = ['--mode', 'yolo'];
const AGY_BYPASS = ['--dangerously-skip-permissions'];

// gate 模式：claude 显式 default；codex/agy 直接省略；zcode 用本机最严格合法值 build。
// zcode 实测合法 mode = build / edit / yolo（`zcode --help`，无 safe），故取 build。
const TABLE = {
  claude: { gate: ['--permission-mode', 'default'], bypass: CLAUDE_BYPASS },
  'claude-main': { gate: ['--permission-mode', 'default'], bypass: CLAUDE_BYPASS },
  codex: { gate: [], bypass: CODEX_BYPASS },
  zcode: { gate: ['--mode', 'build'], bypass: ZCODE_BYPASS },
  agy: { gate: [], bypass: AGY_BYPASS },
  'agy-main': { gate: [], bypass: AGY_BYPASS },
  antigravity: { gate: [], bypass: AGY_BYPASS },
  // B-P0b：opencode/devin/herdr 无 argv 权限旗标，权限经工具级 gate（toolPermission / acpPermissionResult）判决
  opencode: { gate: [], bypass: [] },
  devin: { gate: [], bypass: [] },
  herdr: { gate: [], bypass: [] },
  // B-P1b：cindy-headless 无 argv 权限旗标；权限由 profile.permissionMode + 沙箱判定，
  // 工具级 gate 走 toolPermission('cindy')（spawn 前调用并审计）。
  cindy: { gate: [], bypass: [] }
};

// app-server 走结构化 config.mode，不走 argv
const APP_SERVER_MODE = { gate: 'build', bypass: 'yolo' };

export function mode() {
  const raw = String(process.env.ROUTER_PERMISSION_MODE || '').trim().toLowerCase();
  return raw === 'bypass' ? 'bypass' : 'gate';
}

function audit(agentKind, decision, detail) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE, `${new Date().toISOString()} | ${agentKind} | ${mode()} | ${decision} | ${detail}\n`);
  } catch { /* 审计失败不得阻断任务 */ }
}

/** 返回该 agent 在当前模式下的权限参数数组（直接展开进 argv/args） */
export function permissionArgs(agentKind) {
  const entry = TABLE[agentKind] || { gate: [], bypass: [] };
  const bypassing = mode() === 'bypass';
  const args = [...(bypassing ? entry.bypass : entry.gate)];
  audit(agentKind, bypassing ? 'ALLOW-HIGH-RISK' : 'DENY-HIGH-RISK', JSON.stringify(args));
  return args;
}

/** app-server 专用：返回 createSession 的 config.mode 标量值 */
export function permissionModeValue(agentKind) {
  const bypassing = mode() === 'bypass';
  const value = APP_SERVER_MODE[bypassing ? 'bypass' : 'gate'];
  audit(agentKind, bypassing ? 'ALLOW-HIGH-RISK' : 'DENY-HIGH-RISK', `config.mode=${value}`);
  return value;
}


// 工具级权限对象：opencode 经 OPENCODE_CONFIG_CONTENT.permission 注入（gate=ask / bypass=allow）
const TOOL_GATE = { edit: 'ask', bash: 'ask', webfetch: 'ask' };
const TOOL_BYPASS = { edit: 'allow', bash: 'allow', webfetch: 'allow' };

/** 返回该 agent 的工具级 permission 对象（适配器不再自带 allow 硬编码） */
export function toolPermission(agentKind) {
  const bypassing = mode() === 'bypass';
  const perm = { ...(bypassing ? TOOL_BYPASS : TOOL_GATE) };
  audit(agentKind, bypassing ? 'ALLOW-HIGH-RISK' : 'DENY-HIGH-RISK', 'tool-permission ' + JSON.stringify(perm));
  return perm;
}

/** ACP session/request_permission 的回应判决：默认 gate 取消（拒绝）；显式 bypass 才自动选 allow */
export function acpPermissionResult(agentKind, options) {
  const bypassing = mode() === 'bypass';
  audit(agentKind, bypassing ? 'ALLOW-HIGH-RISK' : 'DENY-HIGH-RISK', 'acp-request-permission');
  if (!bypassing) return { outcome: { outcome: 'cancelled' } };
  const opts = Array.isArray(options) ? options : [];
  const pick = opts.find(o => o.kind === 'allow_always')
    || opts.find(o => o.kind === 'allow_once')
    || opts.find(o => !String(o.kind || '').startsWith('reject'))
    || opts[0];
  return pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
}
