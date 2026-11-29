// C5 · 派单 prompt 契约模板（M1，小件）。
// Derived from crewvela@51525c6 src-tauri/src/multi_agent/plan_validation.rs + 派单构造处（任务书结构, MIT）; rewritten for Alma.
//
// 机制：派给执行体的任务书是一份**结构化契约**，不是自由散文。
// 必填槽固定 8 个；另有两个预留槽（C3 交付哈希 / R3 路由说明），落地前可为空但槽位必须在。
// 本文件提供：渲染（renderDispatchPrompt）/ 静态检查（checkDispatchPrompt）/ 槽位清单。
// skill 侧模板镜像见 alma/skills/dispatch-contract/templates/dispatch-prompt.md（同一套槽位，改一处必须同步另一处，测试会抓漂移）。

/** 必填槽（顺序即渲染顺序）。 */
export const REQUIRED_SLOTS = Object.freeze([
  { key: 'task_id', heading: '任务号', hint: '板上的任务 ID（T<n>），回执与账本都按它对齐' },
  { key: 'goal', heading: '目标', hint: '一句话说清要达成什么；不要写过程流水账' },
  { key: 'context', heading: '背景与相关文件', hint: '接手者没有你的上下文：给路径、给现象、给已知结论' },
  { key: 'constraints', heading: '约束与禁区', hint: '不能碰的文件/目录、不能改的接口、不可越过的权限边界' },
  { key: 'deliverable', heading: '交付物', hint: '产出什么（文件/提交/报告），以及验收人怎么找得到' },
  { key: 'verification', heading: '验证方式', hint: '宿主会跑这条命令并按退出码判标签：0=verified，非 0=taint，缺证据=unknown' },
  { key: 'report_format', heading: '回执格式', hint: '首行必须是 verdict: PASS|FAIL|BLOCKED，正文再写证据' },
  { key: 'ownership', heading: '归属与提交', hint: '只提交自己改的文件（禁 git add -A）；冲突时先停手报告' }
]);

/** 预留槽（可为空，槽位必须在；落地后由 M4 的 C3 / M1 的 R3 填）。 */
export const RESERVED_SLOTS = Object.freeze([
  { key: 'previous_delivery_hash', heading: '上一轮交付哈希', hint: 'C3 宿主验收闸回填：交付哈希进下一轮任务书' },
  { key: 'route_note', heading: '路由说明', hint: 'R3 诚实层回填：为什么派给这位执行体（未命中也要说清）' }
]);

export const ALL_SLOTS = Object.freeze([...REQUIRED_SLOTS, ...RESERVED_SLOTS]);

const headingLine = slot => `## ${slot.heading}`;

/**
 * 按模板渲染任务书。
 * @param {Record<string, string>} fields
 * @returns {string}
 */
export function renderDispatchPrompt(fields = {}) {
  const missing = REQUIRED_SLOTS.filter(s => !String(fields[s.key] ?? '').trim()).map(s => s.key);
  if (missing.length) throw new Error(`dispatch prompt missing required slot(s): ${missing.join(', ')}`);
  const out = ['# 派单任务书（契约模板 · C5）', ''];
  for (const slot of ALL_SLOTS) {
    const value = String(fields[slot.key] ?? '').trim();
    out.push(headingLine(slot), value || '(预留位，本轮为空)', '');
  }
  return out.join('\n');
}

/** 把任务书切成「标题 → 正文」段：标题行以 `## ` 开头，正文到下一个标题行为止。 */
function sectionsOf(text) {
  const map = new Map();
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) { current = heading[1]; map.set(current, []); continue; }
    if (current) map.get(current).push(line);
  }
  for (const [key, lines] of map) map.set(key, lines.join('\n').trim());
  return map;
}

/** 静态检查：必填槽齐全且非空、预留槽位在册、verdict 契约存在。 */
export function checkDispatchPrompt(text) {
  const raw = String(text ?? '');
  const problems = [];
  if (!raw.trim()) return { ok: false, problems: ['empty prompt'] };
  const sections = sectionsOf(raw);
  for (const slot of REQUIRED_SLOTS) {
    if (!sections.has(slot.heading)) { problems.push(`missing slot: ${slot.key}（${slot.heading}）`); continue; }
    const value = sections.get(slot.heading);
    if (!value || value === '(预留位，本轮为空)') problems.push(`empty slot: ${slot.key}（${slot.heading}）`);
  }
  for (const slot of RESERVED_SLOTS) {
    if (!raw.includes(headingLine(slot))) problems.push(`missing reserved slot: ${slot.key}（${slot.heading}）`);
  }
  if (!/verdict:\s*PASS\|FAIL\|BLOCKED/.test(raw)) problems.push('report_format must state the verdict: PASS|FAIL|BLOCKED contract');
  return { ok: problems.length === 0, problems };
}
