// Agent Router Web 大盘 · 规格 v1 的只读快照投影。
//
// 纯函数、零依赖：Node 单测与浏览器页面 import 同一份，状态/配色只有一套映射，
// 不会出现"后端绿、前端灰"的双源漂移。
//
// 数据只来自 Router 现有来源，不新增聚合接口：
//   GET /api/runs        → 运行列表（挑一个运行）
//   GET /api/runs/:id    → run.board（core/board.mjs 写出的 board.json 快照）
// 页面把这两份数据交给 snapshotFrom() 投影成 Snapshot 再渲染；空数据即空态。

export const SPEC_VERSION = 'v1';

// 规格 §2 视觉 token（页面 CSS 同值；这里导出给单测断言配色唯一真源）
export const TOKENS = {
  bg0: '#0B0E1A', bg1: '#12162A', card: '#161B32', card2: '#1A2040',
  line: '#232A45', line2: '#2B3358',
  fg: '#E8ECF8', mut: '#9AA3C7', weak: '#6B7398', link: '#6E8CFF',
};

// 规格 §2 状态色（唯一真源）：运行绿 / 完成灰 / 失败红 / 待执行蓝灰虚线 / 挂起·待审琥珀
export const STATUS = {
  running: { label: '运行中', color: '#22C55E', glow: '0 0 12px rgba(34,197,94,.6)', dashed: false, pulse: true },
  done: { label: '已完成', color: '#8B93B0', glow: 'none', dashed: false, pulse: false },
  failed: { label: '失败', color: '#EF4444', glow: '0 0 12px rgba(239,68,68,.6)', dashed: false, pulse: false },
  queued: { label: '待执行', color: '#5B6B9C', glow: 'none', dashed: true, pulse: false },
  hung: { label: '挂起', color: '#F59E0B', glow: 'none', dashed: false, pulse: false },
  pending: { label: '待审', color: '#F59E0B', glow: 'none', dashed: false, pulse: false },
  read: { label: '已读', color: '#8B93B0', glow: 'none', dashed: false, pulse: false },
};

// 规格 §3 默认 7 位子 Agent（顺序即派发序）＋ §6 轨道色
export const AGENT_ORDER = ['codex', 'zcode', 'devin', 'opencode', 'dsh', 'herdr', 'cindy'];
export const AGENTS = {
  codex: { name: 'Codex', model: 'gpt-5-codex', color: '#8B8FA8', avatar: 'C', avatarBg: '#2A3050' },
  zcode: { name: 'ZCode', model: 'glm-4.6', color: '#3B82F6', avatar: 'Z', avatarBg: '#1E3A8A' },
  devin: { name: 'Devin', model: 'teve-1.5', color: '#22C55E', avatar: 'D', avatarBg: '#14532D' },
  opencode: { name: 'OpenCode', model: 'space-bunny', color: '#F59E0B', avatar: 'O', avatarBg: '#78350F' },
  dsh: { name: 'DSH', model: 'deepseek-v3.2', color: '#6366F1', avatar: 'D', avatarBg: '#312E81' },
  herdr: { name: 'herdr', model: 'herdr-1', color: '#0EA5E9', avatar: 'H', avatarBg: '#0C4A6E' },
  cindy: { name: 'cindy', model: 'cindy-1', color: '#EC4899', avatar: 'c', avatarBg: '#831843' },
};
export const MAIN_TRACK = { id: 'main', name: '主代理', color: '#F97362' };

// 主代理展示名（board 里按 CLI 名记，界面上说人话）
const MAIN_LABEL = {
  claude: 'Claude Code', codex: 'Codex', zcode: 'ZCode', devin: 'Devin',
  opencode: 'OpenCode', dsh: 'DSH', herdr: 'herdr', cindy: 'cindy', antigravity: 'Antigravity',
};

const norm = id => String(id || '').trim().toLowerCase();

/** 未知成员也要有稳定身份：同 id 永远同色同位 */
export function hashColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const palette = ['#8B8FA8', '#3B82F6', '#22C55E', '#F59E0B', '#6366F1', '#EC4899', '#0EA5E9', '#F97362'];
  return palette[h % palette.length];
}

/** 成员元信息；不在默认 7 位里的按 id 派生，不丢卡也不报错 */
export function agentMeta(id) {
  const key = norm(id) || 'unknown';
  const known = AGENTS[key];
  const name = known?.name || MAIN_LABEL[key] || (key === 'unknown' ? '未知' : key[0].toUpperCase() + key.slice(1));
  return {
    id: key,
    name,
    model: known?.model || key,
    color: known?.color || hashColor(key),
    avatar: known?.avatar || name[0].toUpperCase(),
    avatarBg: known?.avatarBg || '#2A3050',
  };
}

/** board 任务状态 → 规格状态词。未知状态按待执行兜底，绝不显示空白。 */
export function taskStatus(task) {
  const s = norm(task?.status);
  if (s === 'in_progress' || s === 'running' || s === 'claimed' || s === 'claimed_checkout') return 'running';
  if (s === 'done' || s === 'completed' || s === 'merged') return 'done';
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled') return 'failed';
  if (s === 'blocked' || s === 'paused' || s === 'hung' || s === 'stalled' || s === 'interrupted') return 'hung';
  return 'queued';
}

/** 报告状态词：board 只有 result 文本，done 任务的回包算已完成，其余算待审 */
export function reportStatus(task) {
  const st = taskStatus(task);
  if (st === 'done') return 'done';
  if (st === 'failed') return 'pending';
  return 'pending';
}

const kindOf = p => {
  const m = String(p || '').toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/);
  return m ? m[1] : 'file';
};

const ms = v => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/** 按规格 §5 取产物路径/产出者；数组里允许字符串或 {path|name,size} */
function artifactsOf(tasks) {
  return tasks.flatMap(t => {
    const list = Array.isArray(t.artifacts) ? t.artifacts : [];
    return list.flatMap(item => {
      const path = typeof item === 'string' ? item : item?.path || item?.name;
      if (!path) return [];
      return [{
        type: 'artifact',
        t: t.id,
        path: String(path),
        kind: typeof item === 'object' && item?.kind ? String(item.kind) : kindOf(path),
        size: typeof item === 'object' && Number.isFinite(item?.size) ? item.size : null,
        producer: norm(t.assignee),
        producerName: agentMeta(t.assignee).name,
      }];
    });
  });
}

function reportsOf(tasks) {
  return tasks
    .filter(t => typeof t.result === 'string' && t.result.trim())
    .map(t => ({
      type: 'report',
      t: t.id,
      summary: String(t.result).trim(),
      status: reportStatus(t),
      agentId: norm(t.assignee),
      agentName: agentMeta(t.assignee).name,
    }));
}

/** 单轨：段=执行窗口，事件=派发/回包。running 的段一直画到 now。 */
function trackOf({ id, name, color, tasks, now }) {
  const segments = [];
  const events = [];
  for (const t of tasks) {
    const created = ms(t.created_at);
    const started = ms(t.started_at) ?? created;
    const finished = ms(t.finished_at);
    const st = taskStatus(t);
    if (created != null) events.push({ at: created, kind: 'dispatch', t: t.id });
    if (finished != null) events.push({ at: finished, kind: 'return', t: t.id });
    if (started != null) segments.push({ from: started, to: finished ?? (st === 'running' || st === 'hung' ? now : started + 1000), t: t.id, status: st });
  }
  return { id, name, color, segments, events };
}

/** 主代理轨：一条总窗口 + 所有派发/回包打点 */
function mainTrackOf(tasks, now, mainName) {
  const events = [];
  let from = null;
  let to = null;
  for (const t of tasks) {
    const created = ms(t.created_at);
    const finished = ms(t.finished_at);
    const st = taskStatus(t);
    if (created != null) { events.push({ at: created, kind: 'dispatch', t: t.id }); from = from == null ? created : Math.min(from, created); }
    const end = finished ?? (st === 'running' || st === 'hung' ? now : null);
    if (end != null) to = to == null ? end : Math.max(to, end);
  }
  const segments = from != null ? [{ from, to: Math.max(to ?? now, from + 1000), t: null, status: 'running' }] : [];
  return { id: 'main', name: mainName || MAIN_TRACK.name, color: MAIN_TRACK.color, segments, events };
}

/**
 * 把一次运行的 board 快照投影成大盘 Snapshot。
 * @param {{run?:object, detail?:object, runs?:object[], now?:number}} input
 */
export function snapshotFrom({ run = null, detail = null, runs = [], now = Date.now() } = {}) {
  const board = detail?.board && typeof detail.board === 'object' ? detail.board : {};
  const tasks = Array.isArray(board.tasks) ? board.tasks : [];
  const mainId = norm(detail?.settings?.main || run?.settings?.main || 'claude');
  const mainName = MAIN_LABEL[mainId] || agentMeta(mainId).name;

  // 子 Agent 卡：默认 7 位恒定存在（空任务卡也是信息），board 里出现的其他 assignee 追加在后
  const seen = new Set(AGENT_ORDER);
  const extras = [];
  for (const t of tasks) {
    const id = norm(t.assignee);
    if (!id || id === mainId || id === 'manager' || seen.has(id)) continue;
    seen.add(id);
    extras.push(id);
  }
  const agents = [...AGENT_ORDER, ...extras].map(id => {
    const meta = agentMeta(id);
    const own = tasks.filter(t => norm(t.assignee) === id);
    const statuses = own.map(taskStatus);
    const status = statuses.includes('running') ? 'running'
      : statuses.includes('failed') ? 'failed'
        : statuses.includes('hung') ? 'hung'
          : statuses.includes('queued') ? 'queued'
            : statuses.length ? 'done' : 'queued';
    return {
      ...meta,
      status,
      tasks: own.map(t => ({ t: t.id, title: t.title || '（未命名任务）', status: taskStatus(t) })),
    };
  });

  const breakdown = tasks.map(t => {
    const meta = agentMeta(t.assignee);
    return {
      t: t.id,
      agentId: meta.id,
      agentName: meta.name,
      title: t.title || '（未命名任务）',
      status: taskStatus(t),
      rawStatus: t.status || 'pending',
      createdAt: t.created_at || null,
      startedAt: t.started_at || null,
      finishedAt: t.finished_at || null,
    };
  });

  const artifacts = artifactsOf(tasks);
  const reports = reportsOf(tasks);
  const tracks = [
    mainTrackOf(tasks, now, MAIN_TRACK.name),
    ...agents.map(a => trackOf({ id: a.id, name: a.name, color: a.color, tasks: tasks.filter(t => norm(t.assignee) === a.id), now })),
  ];

  const snapshot = {
    spec: SPEC_VERSION,
    runId: detail?.id || run?.id || null,
    goal: detail?.goal || run?.goal || '',
    repo: detail?.settings?.repo || run?.settings?.repo || '',
    main: {
      id: mainId,
      name: mainName,
      online: (detail?.status || run?.status) === 'running',
      inbox: 'read_inbox',
      breakdown,
    },
    agents,
    breakdown,
    artifacts,
    reports,
    tracks,
    updatedAt: new Date(now).toISOString(),
    live: !!run?.live,
  };
  return { ...snapshot, counts: countsOf({ ...snapshot, runs }) };
}

/** 规格 §9：计数一律数组长度，禁止手写数字 */
export function countsOf(snapshot = {}) {
  const tasks = Array.isArray(snapshot.breakdown) ? snapshot.breakdown : [];
  const n = k => tasks.filter(t => t.status === k).length;
  const artifacts = Array.isArray(snapshot.artifacts) ? snapshot.artifacts : [];
  const reports = Array.isArray(snapshot.reports) ? snapshot.reports : [];
  const runs = Array.isArray(snapshot.runs) ? snapshot.runs : [];
  return {
    total: tasks.length,
    running: n('running'),
    done: n('done'),
    failed: n('failed'),
    queued: n('queued') + n('hung'),
    artifacts: artifacts.length,
    reports: reports.length,
    agents: Array.isArray(snapshot.agents) ? snapshot.agents.length : 0,
    finishedRuns: runs.filter(r => ['finished', 'done', 'completed'].includes(norm(r?.status))).length,
  };
}

/** 泳道时间窗：有数据就包住全部事件，没有就返回 null（页面显示空态文案） */
export function timeDomain(tracks = [], { windowMs = 10 * 60 * 1000 } = {}) {
  const pts = [];
  for (const tr of tracks) {
    for (const e of tr.events || []) if (Number.isFinite(e.at)) pts.push(e.at);
    for (const s of tr.segments || []) {
      if (Number.isFinite(s.from)) pts.push(s.from);
      if (Number.isFinite(s.to)) pts.push(s.to);
    }
  }
  if (!pts.length) return null;
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = Math.max(max - min, 1000);
  const pad = Math.max(windowMs / 20, span * 0.05);
  const from = min - pad;
  const to = Math.max(min + windowMs * 0.25, max) + pad;
  return { from, to };
}

/** 选一个默认运行：优先进行中的，其次最新 */
export function pickRun(runs = []) {
  const list = Array.isArray(runs) ? runs.filter(Boolean) : [];
  if (!list.length) return null;
  const live = list.filter(r => r.live);
  const pool = live.length ? live : list;
  return [...pool].sort((a, b) => Number(b.mtime || 0) - Number(a.mtime || 0))[0];
}

/** 顶栏胶囊文案（规格 §1/§8） */
export function capsuleText(counts = {}, { connected = true, hung = false } = {}) {
  if (!connected) return '连接断开·重试中…';
  if (hung) return '已挂起 · 动画暂停';
  return `协作中 ${counts.done ?? 0} 执行完成 ${counts.total ?? 0} 任务 ${counts.finishedRuns ?? 0} 已完成 ${counts.running ?? 0} 个任务执行中`;
}

/** 回包唯一键：产物看路径，报告看摘要；页面 NEW 角标与 toast 用同一把尺 */
export const replyKey = item => (item?.type === 'report'
  ? `r:${item.t}:${item.summary ?? ''}`
  : `a:${item.t}:${item.path ?? ''}`);

/** 新回包检测：给页面做顶部插入 + NEW 角标 + toast */
export function newReplies(prev = {}, next = {}) {
  const before = new Set([
    ...(prev.artifacts || []).map(replyKey),
    ...(prev.reports || []).map(replyKey),
  ]);
  return [...(next.artifacts || []), ...(next.reports || [])].filter(item => !before.has(replyKey(item)));
}
