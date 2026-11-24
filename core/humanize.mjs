// OWNER: FACTORY
// R5 人话报错：把典型失败翻译成「原因 + 修复指引」，禁止裸 stack。
// 三类主用例：缺 key/配置 · 预算超限 · 端点不通。其余按 code/message 归类，未知错误也给可执行指引。
const NET_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']);
const NET_PATTERNS = /(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|connect .* refused|connection refused|timed? ?out)/i;
const KEY_PATTERNS = /(api[_ -]?key|apikey|missing key|no key|unauthori[sz]ed|401|invalid.*key|credential|not configured|缺少.*(key|密钥|配置))/i;
const BUDGET_PATTERNS = /(budget|预算|quota|额度|402|exhausted|超限|超预算)/i;

export class HumanError extends Error {
  constructor(human) {
    super(human.message);
    this.name = 'HumanError';
    this.code = human.code;
    this.title = human.title;
    this.fix = Array.isArray(human.fix) ? human.fix : [];
    this.human = human;
  }
}

const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/** 统一形状：{code,title,summary,cause,fix[],retryable,where,detail}；detail 只放安全短文本。 */
function make({ code, title, summary, cause, fix = [], retryable = false, where = null, detail = null }) {
  return {
    code, title, summary,
    message: `${summary}${cause ? '（原因：' + clean(cause) + '）' : ''}`,
    cause: cause ? clean(cause) : null,
    fix: fix.filter(Boolean).map(clean),
    retryable: !!retryable,
    where: where ? clean(where) : null,
    detail: detail ? clean(detail).slice(0, 300) : null,
    human: true
  };
}

export function missingKeyError({ name = 'API_KEY', file = '.env', where = null } = {}) {
  return make({
    code: 'MISSING_KEY',
    title: '缺少密钥/配置',
    summary: `缺少 ${name}，本次调用无法发到模型端点`,
    cause: `${name} 未设置（或写成了空值）`,
    fix: [
      `在 ${file} 补一行 ${name}=<你的密钥>（只写本地文件，别贴到聊天/日志）`,
      '保存后重启服务：hermes gateway stop → schtasks /run /tn \\Hermes_Gateway_bccdd8f4',
      '只想临时验证：在当前进程注入同名环境变量后重试（不会落盘）'
    ],
    retryable: true,
    where
  });
}

export function budgetExceededError({ spent = null, limit = null, runId = null, where = null } = {}) {
  return make({
    code: 'BUDGET_EXCEEDED',
    title: '预算已耗尽',
    summary: `本次调用被拒绝：剩余预算不足以支付这一步${runId ? `（run ${runId}）` : ''}`,
    cause: spent != null && limit != null ? `已用 ${spent} / 上限 ${limit}` : 'run 预算已达上限',
    fix: [
      '到面板/治理页把该 run 的预算调高（人工裁决 resume 时 topUp），再重试',
      '或把这一步换成更便宜的档位（local-quick / dispatch 低额度档）',
      '预算恢复前不要重复重试——每次重试都会再记一笔被拒记录'
    ],
    retryable: true,
    where
  });
}

export function endpointUnreachableError({ url = null, code = null, where = null, detail = null } = {}) {
  return make({
    code: 'ENDPOINT_UNREACHABLE',
    title: '端点连不上',
    summary: `连不上${url ? ' ' + url : '目标端点'}，请求没有发出去`,
    cause: code ? `${code}${detail ? '（' + detail + '）' : ''}` : '网络拒绝/超时',
    fix: [
      '确认目标服务已启动，且端口与配置一致（本机服务用 127.0.0.1，不要写 0.0.0.0）',
      '先手动探活：curl.exe -s -o NUL -w "%{http_code}" ' + (url || '<url>') +
        ' → 期望 200/30x，不是 000',
      '若是本机 5433/3931 这类一次性实例：重新拉起对应容器/进程后再重试',
      '被防火墙/代理拦截时，先临时关代理或加白名单，再重试'
    ],
    retryable: true,
    where,
    detail
  });
}

/**
 * 通用翻译：任何错误进来都得到人话版（无 stack）。
 * @param {unknown} err
 * @param {{where?:string, url?:string, hint?:object}} ctx
 */
export function explainError(err, ctx = {}) {
  const where = ctx.where || null;
  // 已是人话版（HumanError / 人话对象）→ 原样返回，保留 title/fix
  if (err && typeof err === 'object') {
    const h = err.human && typeof err.human === 'object' ? err.human : null;
    if (h && h.code && Array.isArray(h.fix)) return h;
    if (err.human === true && err.code && Array.isArray(err.fix)) return err;
  }
  const code = err?.code || err?.cause?.code || null;
  const name = err?.name || '';
  const msg = clean(err?.message || err?.cause?.message || err || '');
  const url = ctx.url || err?.url || null;

  if (code === 'MISSING_KEY' || name === 'MissingKeyError' || (KEY_PATTERNS.test(msg) && !BUDGET_PATTERNS.test(msg))) {
    const keyName = (msg.match(/[A-Z][A-Z0-9_]{3,}(?:_API_KEY|_KEY|_TOKEN)/) || [])[0] || (ctx.hint?.name || 'API_KEY');
    return missingKeyError({ name: keyName, file: ctx.hint?.file || '.env', where });
  }
  if (code === 'BUDGET_EXCEEDED' || BUDGET_PATTERNS.test(msg)) {
    return budgetExceededError({ ...(ctx.hint || {}), where, runId: ctx.hint?.runId || err?.runId || null });
  }
  if (NET_CODES.has(code) || NET_PATTERNS.test(msg)) {
    return endpointUnreachableError({ url, code, where, detail: msg });
  }
  if (code === 'ENOENT') {
    return make({
      code: 'FILE_NOT_FOUND',
      title: '文件不存在',
      summary: `找不到${ctx.hint?.file ? ' ' + ctx.hint.file : '所需文件'}`,
      cause: '路径写错或文件被移动/删除',
      fix: ['检查路径拼写（Windows 用盘符:\\\\ 或正斜杠 /）', '确认文件确实存在：dir "<路径>"', '若是配置模板，先从 .example 复制一份再改'],
      retryable: true,
      where
    });
  }
  return make({
    code: code || 'UNEXPECTED_ERROR',
    title: '操作失败',
    summary: msg ? `操作失败：${msg.slice(0, 160)}` : '操作失败（未提供原因）',
    cause: name && name !== 'Error' ? name : null,
    fix: [
      '先重试一次；重复失败再按错误码查日志（logs/ 或进程标准错误）',
      '把错误码和发生时间带上再报障，不要只贴 "失败了"',
      '涉及密钥/口令时不要贴原文，报错里已脱敏'
    ],
    retryable: true,
    where,
    detail: msg
  });
}

/** 给 HTTP 响应用的短形状（不含 stack）。 */
export function errorPayload(err, ctx = {}) {
  const h = explainError(err, ctx);
  return { ok: false, error: { code: h.code, title: h.title, message: h.message, cause: h.cause, fix: h.fix, retryable: h.retryable } };
}

export const ERROR_HINTS = Object.freeze({
  missingKey: '缺少密钥/配置 → 补 .env 或进程 env，重启服务',
  budget: '预算超限 → 人工裁决 topUp 后重试，或换低额度档位',
  endpoint: '端点不通 → 先 curl 探活，再查端口/防火墙/代理'
});
