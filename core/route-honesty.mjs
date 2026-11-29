// R3 · 路由诚实层（M1，小件）。
// Derived from ruflo@2d4180f v3/@claude-flow/cli/src/mcp-tools/hooks-tools.ts:915-960（matched/reason/note 语义, MIT）
//   + plugins/ruflo-mods/hooks/route/route-task.ts（matched:false / no-match-default）; rewritten for Alma.
//   中文分词表 = 自建（不抄上游实现）。
//
// 机制：路由必须说实话——没匹配就说没匹配。
//   matched:true  → reason='keyword-match'，note 给出命中的词与席位。
//   matched:false → 三原因枚举之一 + **非空 note**（默认建议不等于决策，调用方必须能分支）。
//   三原因：
//     1) no-routable-text：整段没有可匹配的字词（纯符号/空白）。
//     2) non-latin-unmatched：非拉丁文字（中文等）在自建分词表里也没命中。
//     3) no-match-default：有可匹配文本，但关键词表没命中，落默认席位。
// 自建中文分词表让中文不再「天然匹配不上」：命中即 matched:true（这是 Alma 侧的有意增强，非上游行为）。

/** 三原因枚举（matched:false 时必取其一）。 */
export const NO_MATCH_REASONS = Object.freeze({
  NO_TEXT: 'no-routable-text',
  NON_LATIN: 'non-latin-unmatched',
  NO_MATCH: 'no-match-default'
});

/** matched:true 的唯一理由标记。 */
export const MATCH_REASON = 'keyword-match';

/** 真实命中的置信度；未命中必须严格更低（0.3，对齐上游 NO_MATCH_CONFIDENCE）。 */
export const MATCH_CONFIDENCE = 0.6;
export const NO_MATCH_CONFIDENCE = 0.3;

/**
 * 自建中文分词表：意图 → 关键词（含常见两字组合与英文别名）。
 * 只做「子串命中」+ 拉丁词边界，不做统计分词；表小、可审、可扩。
 */
export const ZH_TOKEN_TABLE = Object.freeze([
  { seat: 'code', tokens: ['代码', '修复', '重构', '实现', '缺陷', '调试', '测试', '单测', '编译', 'refactor', 'bug', 'fix'] },
  { seat: 'page', tokens: ['页面', '前端', '样式', '布局', '组件', '截图', '界面', 'ui', 'css', 'react'] },
  { seat: 'review', tokens: ['审查', '评审', '复审', '检查', '安全', '合规', 'review', 'audit'] },
  { seat: 'quick', tokens: ['摘要', '总结', '快', '简短', '概述', 'summary', 'quick'] },
  { seat: 'plan', tokens: ['计划', '规划', '排期', '拆解', '架构', '设计', 'plan', 'design'] }
]);

const LATIN = /[A-Za-zÀ-ɏ]/;
const ROUTABLE = /[\p{L}\p{N}]/u;
const NON_LATIN_LETTER = /(?![A-Za-zÀ-ɏ])\p{L}/u;

const escapeRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 拉丁词：词边界 + 简单词形变化；含空白或斜杠的词条按字面匹配。 */
function latinMatcher(token) {
  const escaped = escapeRegex(token.toLowerCase());
  const body = /[\s/]/.test(token) ? escaped : `${escaped}(?:s|es|ing|ed)?`;
  return new RegExp(`\\b${body}\\b`, 'i');
}

const COMPILED = ZH_TOKEN_TABLE.map(row => ({
  seat: row.seat,
  tokens: [...row.tokens],
  latin: row.tokens.filter(t => LATIN.test(t)).map(t => ({ token: t, re: latinMatcher(t) })),
  han: row.tokens.filter(t => !LATIN.test(t))
}));

function matchRow(text) {
  for (const row of COMPILED) {
    const hitLatin = row.latin.filter(entry => entry.re.test(text)).map(entry => entry.token);
    const hitHan = row.han.filter(token => text.includes(token));
    const hits = [...hitHan, ...hitLatin];
    if (hits.length) return { seat: row.seat, hits };
  }
  return null;
}

/**
 * 诚实路由判定（纯函数）。
 * @param {string} task 任务描述
 * @param {{fallbackSeat?: string, table?: Array}} opts
 * @returns {{matched: boolean, seat: string, confidence: number, reason: string, note: string, tokens: string[]}}
 */
export function routeHonest(task, { fallbackSeat = 'code', table = null } = {}) {
  const text = typeof task === 'string' ? task.trim() : '';
  const seats = table || COMPILED.map(r => r.seat);

  if (!text || !ROUTABLE.test(text)) {
    return {
      matched: false,
      seat: fallbackSeat,
      confidence: NO_MATCH_CONFIDENCE,
      reason: NO_MATCH_REASONS.NO_TEXT,
      note: '整段没有可匹配的字词（纯符号或空白），落默认席位；默认建议不是决策。',
      tokens: []
    };
  }

  const hit = matchRow(text);
  if (hit && seats.includes(hit.seat)) {
    return {
      matched: true,
      seat: hit.seat,
      confidence: MATCH_CONFIDENCE,
      reason: MATCH_REASON,
      note: `命中分词表关键词：${hit.hits.join('、')} → ${hit.seat}`,
      tokens: hit.hits
    };
  }

  const nonLatin = NON_LATIN_LETTER.test(text);
  return {
    matched: false,
    seat: fallbackSeat,
    confidence: NO_MATCH_CONFIDENCE,
    reason: nonLatin ? NO_MATCH_REASONS.NON_LATIN : NO_MATCH_REASONS.NO_MATCH,
    note: nonLatin
      ? '文本含非拉丁文字，自建分词表也未命中（未命中不等于默认正确）。'
      : '关键词表未命中，落默认席位；默认建议不是决策。',
    tokens: []
  };
}

/** 诚实三元组自检：matched:false 必须有 reason + 非空 note；matched:true 必须无 reason 或为命中标记。 */
export function assertHonest(result) {
  if (!result || typeof result !== 'object') return { ok: false, error: 'route result is not an object' };
  if (result.matched === true) {
    if (result.reason !== MATCH_REASON) return { ok: false, error: `matched:true must carry reason=${MATCH_REASON}` };
    if (!Array.isArray(result.tokens) || !result.tokens.length) return { ok: false, error: 'matched:true must name the hit tokens' };
    return { ok: true };
  }
  const reasons = Object.values(NO_MATCH_REASONS);
  if (!reasons.includes(result.reason)) return { ok: false, error: `matched:false needs one of ${reasons.join('|')}` };
  if (typeof result.note !== 'string' || !result.note.trim()) return { ok: false, error: 'matched:false must carry a non-empty note' };
  if (result.confidence >= MATCH_CONFIDENCE) return { ok: false, error: 'no-match confidence must rank below every real match' };
  return { ok: true };
}
