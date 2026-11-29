// Agent Router Web 大盘 · 页面行为（只读）
// 数据只走现有接口：GET /api/runs + GET /api/runs/:id（含 core/board.mjs 的 board 快照）。
// 投影逻辑在 /router-board.mjs（与 Node 单测同一份），本文件只管渲染 / 联动 / 泳道交互。
import {
  STATUS, snapshotFrom, timeDomain, pickRun, capsuleText, newReplies, replyKey,
} from '/router-board.mjs';

const $ = sel => document.querySelector(sel);
const REFRESH_MS = 4000;
const LABEL_W = () => {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--rb-label-w');
  return parseFloat(v) || 86;
};

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const st = key => STATUS[key] || STATUS.queued;
const label = key => st(key).label;
const color = key => st(key).color;
const pad2 = n => String(n).padStart(2, '0');
const hhmmss = ms => {
  if (!Number.isFinite(ms)) return '--:--:--';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const sizeText = n => (Number.isFinite(n) ? (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`) : '');

const state = {
  runs: [],
  runId: null,
  snap: snapshotFrom({}),
  prev: null,
  focus: null,
  filter: 'all',
  solo: null,
  hung: false,
  connected: null,
  view: null,
  windowMs: 10 * 60 * 1000,
  models: new Map(),
  newKeys: new Set(),
  timer: null,
  polling: false,
  locked: false,
};

/* ---------------- 数据 ---------------- */
async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = (await res.json())?.error || msg; } catch {}
    throw new Error(msg);
  }
  return res.json();
}

function renderRunSelect() {
  const sel = $('#rb-run');
  if (!sel) return;
  if (!state.runs.length) {
    sel.innerHTML = '<option value="">暂无运行</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = state.runs.map(r => {
    const goal = String(r.goal || '未命名运行').replace(/\s+/g, ' ').slice(0, 26);
    const flag = r.live ? '● ' : '';
    return `<option value="${esc(r.id)}"${r.id === state.runId ? ' selected' : ''}>${flag}${esc(goal)} · ${esc(r.status || '')}</option>`;
  }).join('');
}

async function load({ initial = false } = {}) {
  if (state.polling) return;
  state.polling = true;
  try {
    const runs = await getJson('/api/runs');
    state.runs = Array.isArray(runs) ? runs : [];
    let chosen = state.runId ? state.runs.find(r => r.id === state.runId) : null;
    if (!chosen) chosen = pickRun(state.runs);
    state.runId = chosen?.id || null;
    renderRunSelect();
    if (!chosen) {
      const empty = snapshotFrom({ runs: state.runs });
      state.prev = empty;
      render(empty);
      setConnected(true);
      return;
    }
    const detail = await getJson(`/api/runs/${encodeURIComponent(chosen.id)}`);
    const snap = snapshotFrom({ runs: state.runs, run: chosen, detail, now: Date.now() });
    const added = state.prev ? newReplies(state.prev, snap) : [];
    state.prev = snap;
    render(snap);
    setConnected(true);
    if (added.length && !initial) {
      for (const item of added) state.newKeys.add(replyKey(item));
      paintNew();
      const first = added[0];
      const who = first.type === 'report' ? (first.agentName || '子代理') : (first.producerName || '子代理');
      const digest = first.type === 'report' ? String(first.summary || '').slice(0, 24) : String(first.path || '').slice(0, 24);
      toast(`${first.t} ${who} 已回包：${digest}`);
      setTimeout(() => { state.newKeys.clear(); paintNew(); }, 2000);
    }
  } catch {
    setConnected(false);
  } finally {
    state.polling = false;
  }
}

/* ---------------- 渲染 ---------------- */
const ORDER = { running: 0, failed: 1, hung: 2, queued: 3, done: 4 };
const tIndex = t => {
  const m = String(t || '').match(/(\d+)/);
  return m ? Number(m[1]) : 999;
};

function render(snap) {
  state.snap = snap;
  renderCards(snap);
  renderMain(snap);
  renderArtifacts(snap);
  renderReports(snap);
  renderTimeline(snap);
  const counts = snap.counts || {};
  $('#rb-queue-count').textContent = counts.total ?? 0;
  $('#rb-sink-count').textContent = (counts.artifacts ?? 0) + (counts.reports ?? 0);
  applyFilter();
  applyFocusClasses();
  requestAnimationFrame(drawLinks);
  setTimeout(drawLinks, 180);
}

function renderCards(snap) {
  const el = $('#rb-cards');
  const agents = [...(snap.agents || [])].sort((a, b) => {
    const d = (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9);
    if (d) return d;
    const ta = tIndex(a.tasks?.[0]?.t);
    const tb = tIndex(b.tasks?.[0]?.t);
    return ta - tb;
  });
  el.innerHTML = agents.map(a => {
    const s = st(a.status);
    const lines = a.tasks?.length
      ? a.tasks.map(t => `<div class="rb-task-line" title="${esc(t.title)}">
          <span class="rb-t">${esc(t.t)}</span>
          <span class="rb-task-title">${esc(t.title)}</span>
          <span class="rb-state" data-status="${esc(t.status)}">${esc(label(t.status))}</span>
        </div>`).join('')
      : '<div class="rb-task-line rb-weak"><span class="rb-task-title">— 暂无任务，等待主代理分派</span></div>';
    return `<article class="rb-card" data-agent="${esc(a.id)}" data-status="${esc(a.status)}"
        tabindex="0" role="option" aria-selected="false" aria-label="${esc(a.name)} ${esc(s.label)}">
      <span class="rb-card-dot" aria-hidden="true"></span>
      <div class="rb-card-top">
        <span class="rb-avatar" style="background:${esc(a.avatarBg)}">${esc(a.avatar)}</span>
        <span class="rb-card-name">${esc(a.name)}</span>
        <span class="rb-state" data-status="${esc(a.status)}">${esc(s.label)}</span>
      </div>
      <div class="rb-card-model">${esc(a.model)}</div>
      ${lines}
    </article>`;
  }).join('');
}

function renderMain(snap) {
  const el = $('#rb-main');
  const main = snap.main || {};
  const rows = snap.breakdown || [];
  const failed = rows.some(t => t.status === 'failed');
  const empty = !rows.length;
  el.dataset.state = empty ? 'empty' : failed ? 'failed' : 'ok';
  el.innerHTML = `
    <div class="rb-main-head">
      <div class="rb-main-ava" aria-hidden="true">C</div>
      <div class="rb-main-name">${esc(main.name || 'Claude Code')}</div>
      <div class="rb-main-sub" data-online="${main.online ? 'true' : 'false'}">
        <i aria-hidden="true"></i>${main.online ? '在线' : '离线'} · 主代理 · 拆解 ${(snap.agents || []).length} · ${esc(main.inbox || 'read_inbox')}
      </div>
    </div>
    <div class="rb-main-goal" title="${esc(snap.goal || '')}">${esc(snap.goal || '暂无拆解，主代理等待输入')}</div>
    <div class="rb-hr"></div>
    <div class="rb-trows" role="list" aria-label="任务分派">
      ${rows.length ? rows.map(t => `
        <div class="rb-trow" data-t="${esc(t.t)}" data-agent="${esc(t.agentId)}" data-status="${esc(t.status)}"
             role="listitem" tabindex="0" title="${esc(t.title)}">
          <span class="rb-t">${esc(t.t)}</span>
          <span class="rb-trow-title">${esc(t.agentName)} · ${esc(t.title)}</span>
          <span class="rb-state" data-status="${esc(t.status)}">${esc(label(t.status))}</span>
        </div>`).join('') : '<div class="rb-trow rb-weak">暂无拆解，主代理等待输入</div>'}
    </div>
    <div class="rb-hr"></div>
    <div class="rb-main-counts">
      <button class="rb-count" type="button" data-scroll="artifacts">产物汇总 <b class="rb-num">${snap.counts?.artifacts ?? 0}</b></button>
      <button class="rb-count" type="button" data-scroll="reports">任务报告 <b class="rb-num">${snap.counts?.reports ?? 0}</b></button>
    </div>
    <div class="rb-main-tip">${empty ? '暂无拆解，主代理等待输入' : failed ? '分派中断，可重试' : '子代理绘制已载入，主代理整合分发'}</div>
    ${failed ? '<button class="rb-retry" type="button" disabled title="只读大盘：请在控制台重试">重试分派</button>' : ''}`;
}

function renderArtifacts(snap) {
  const el = $('#rb-artifacts');
  const items = snap.artifacts || [];
  $('#rb-artifacts-count').textContent = items.length;
  $('#rb-artifacts-path').textContent = snap.repo || '';
  state.models.clear();
  if (!items.length) { el.innerHTML = '<p class="rb-empty">暂无产物，子Agent回包后在此汇总</p>'; return; }
  el.innerHTML = items.map((a, i) => {
    const key = `a${i}`;
    state.models.set(key, a);
    const tip = [a.t, a.producerName, a.kind, sizeText(a.size)].filter(Boolean).join(' · ');
    return `<div class="rb-row" data-key="${key}" data-t="${esc(a.t)}" data-agent="${esc(a.producer)}"
        data-kind="artifact" tabindex="0" title="${esc(tip)}">
      <span class="rb-t">${esc(a.t)}</span>
      <div class="rb-row-main"><span class="rb-file">${esc(a.path.split(/[\\/]/).pop())}</span>
        <span class="rb-weak" style="font-size:11px">${esc(a.kind)}${a.size ? ' · ' + esc(sizeText(a.size)) : ''} · ${esc(a.producerName)}</span>
      </div>
    </div>`;
  }).join('');
}

function renderReports(snap) {
  const el = $('#rb-reports');
  const items = snap.reports || [];
  $('#rb-reports-count').textContent = items.length;
  if (!items.length) { el.innerHTML = '<p class="rb-empty">暂无报告</p>'; return; }
  el.innerHTML = items.map((r, i) => {
    const key = `r${i}`;
    state.models.set(key, r);
    return `<div class="rb-row" data-key="${key}" data-t="${esc(r.t)}" data-agent="${esc(r.agentId)}"
        data-kind="report" tabindex="0" title="${esc(r.summary)}">
      <span class="rb-t">${esc(r.t)}</span>
      <div class="rb-row-main"><span class="rb-sum">${esc(r.summary)}</span></div>
      <span class="rb-row-state rb-state" data-status="${esc(r.status)}">${esc(label(r.status))}</span>
    </div>`;
  }).join('');
}

function paintNew() {
  document.querySelectorAll('.rb-row').forEach(row => {
    const model = state.models.get(row.dataset.key);
    if (!model) return;
    row.classList.toggle('is-new', state.newKeys.has(replyKey(model)));
  });
}

/* ---------------- 泳道 ---------------- */
function domainNow() {
  if (state.view) return state.view;
  return timeDomain(state.snap.tracks || [], { windowMs: state.windowMs });
}

function renderTimeline(snap) {
  const tracksEl = $('#rb-tracks');
  const axisEl = $('#rb-axis');
  const tracks = snap.tracks || [];
  const hasData = tracks.some(t => (t.segments || []).length || (t.events || []).length);
  const dom = domainNow();
  state.domain = dom;
  if (!hasData || !dom) {
    tracksEl.innerHTML = '<p class="rb-tl-empty">等待首次派发，时间轴将从这里开始</p>';
    axisEl.innerHTML = '';
    return;
  }
  const span = Math.max(dom.to - dom.from, 1);
  const pct = t => (t - dom.from) / span * 100;
  const clamp = v => Math.max(0, Math.min(100, v));

  tracksEl.innerHTML = tracks.map(track => {
    const segs = (track.segments || []).map(s => {
      const a = clamp(pct(s.from));
      const b = clamp(pct(s.to));
      const w = Math.max(b - a, 0.35);
      return `<span class="rb-seg" data-status="${esc(s.status || 'done')}" data-t="${esc(s.t || '')}"
        style="--seg:${esc(track.color)};left:${a.toFixed(3)}%;width:${w.toFixed(3)}%" title="${esc(track.name)} · ${esc(label(s.status || 'done'))} · ${hhmmss(s.from)} → ${hhmmss(s.to)}"></span>`;
    }).join('');
    const evs = (track.events || []).map(e => {
      const x = clamp(pct(e.at));
      const kindText = e.kind === 'dispatch' ? '派发' : '回包';
      return `<span class="rb-ev" data-kind="${esc(e.kind)}" data-t="${esc(e.t || '')}"
        style="left:${x.toFixed(3)}%" title="${esc(track.name)} · ${kindText} · ${hhmmss(e.at)}${e.t ? ' · ' + esc(e.t) : ''}"></span>`;
    }).join('');
    return `<div class="rb-track" data-track="${esc(track.id)}">
      <button class="rb-track-name" type="button" data-solo="${esc(track.id)}" title="只看 ${esc(track.name)}">
        <i style="background:${esc(track.color)}"></i><span>${esc(track.name)}</span>
      </button>
      <div class="rb-lane">${segs}${evs}</div>
    </div>`;
  }).join('');

  const ticks = [];
  for (let i = 0; i <= 4; i++) {
    const at = dom.from + span * (i / 4);
    ticks.push(`<span class="rb-tick" style="left:${(i * 25).toFixed(2)}%">${hhmmss(at)}</span>`);
  }
  axisEl.innerHTML = ticks.join('');
  applySolo();
  paintAnchor();
}

/** 选中链路回放时才出现的金色锚线（规格 §6：常态不许常驻金线） */
function paintAnchor() {
  document.querySelectorAll('.rb-anchor').forEach(n => n.remove());
  const f = state.focus;
  const dom = state.domain;
  if (!f || f.trackAt == null || !dom) return;
  const lanes = [...document.querySelectorAll('.rb-track')];
  const lane = lanes.find(n => n.dataset.track === f.agentId)?.querySelector('.rb-lane');
  if (!lane) return;
  const span = Math.max(dom.to - dom.from, 1);
  const pct = Math.max(0, Math.min(100, (f.trackAt - dom.from) / span * 100));
  const mark = document.createElement('span');
  mark.className = 'rb-anchor';
  mark.style.left = `${pct.toFixed(3)}%`;
  lane.appendChild(mark);
}

function applySolo() {
  document.querySelectorAll('.rb-track').forEach(node => {
    node.classList.toggle('is-hidden', !!state.solo && node.dataset.track !== state.solo);
  });
}

function setView(view) {
  state.view = view;
  $('#rb-live')?.setAttribute('aria-pressed', String(!view));
  renderTimeline(state.snap);
}

/* ---------------- 虚线联动 ---------------- */
function drawLinks() {
  const svg = $('#rb-links');
  const grid = $('#rb-grid');
  if (!svg || !grid) return;
  if (window.innerWidth <= 1024) { svg.innerHTML = ''; return; }
  const gr = grid.getBoundingClientRect();
  const main = $('#rb-main');
  if (!gr.width || !main) { svg.innerHTML = ''; return; }
  const mr = main.getBoundingClientRect();
  svg.setAttribute('width', String(Math.round(gr.width)));
  svg.setAttribute('height', String(Math.round(gr.height)));
  svg.setAttribute('viewBox', `0 0 ${Math.round(gr.width)} ${Math.round(gr.height)}`);

  const parts = [];
  const link = (from, to, stroke, cls, key) => {
    const dx = Math.max(30, Math.abs(to.x - from.x) * 0.45);
    const d = `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${(from.x + (to.x > from.x ? dx : -dx)).toFixed(1)} ${from.y.toFixed(1)}, ${(to.x - (to.x > from.x ? dx : -dx)).toFixed(1)} ${to.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
    parts.push(`<path class="rb-link ${cls}" data-link="${esc(key)}" style="stroke:${stroke};color:${stroke}" d="${d}"></path>`);
    parts.push(`<circle class="rb-link-end" style="color:${stroke}" cx="${from.x.toFixed(1)}" cy="${from.y.toFixed(1)}" r="2.6"></circle>`);
    parts.push(`<circle class="rb-link-end" style="color:${stroke}" cx="${to.x.toFixed(1)}" cy="${to.y.toFixed(1)}" r="2.6"></circle>`);
  };

  // 主卡左右两侧各留一段"扇面"：每条链落在不同高度，不挤成一点
  const anchorY = (index, total) => mr.top - gr.top + mr.height * (0.18 + 0.64 * ((index + 0.5) / Math.max(total, 1)));

  const cardDots = [...document.querySelectorAll('.rb-card')]
    .filter(card => !card.classList.contains('is-hidden'))
    .flatMap(card => {
      const dot = card.querySelector('.rb-card-dot');
      if (!dot) return [];
      const dr = dot.getBoundingClientRect();
      return dr.width ? [{ card, x: dr.left + dr.width / 2 - gr.left, y: dr.top + dr.height / 2 - gr.top }] : [];
    });
  cardDots.forEach((entry, i) => {
    const s = entry.card.dataset.status;
    const cls = s === 'running' ? 'is-running' : s === 'failed' ? 'is-failed' : '';
    link({ x: mr.left - gr.left, y: anchorY(i, cardDots.length) }, { x: entry.x, y: entry.y }, color(s), cls, `agent:${entry.card.dataset.agent}`);
  });

  const panelDots = [...document.querySelectorAll('.rb-panel')].flatMap(panel => {
    const dot = panel.querySelector('.rb-side-dot');
    if (!dot) return [];
    const dr = dot.getBoundingClientRect();
    return dr.width ? [{ panel, x: dr.left + dr.width / 2 - gr.left, y: dr.top + dr.height / 2 - gr.top }] : [];
  });
  panelDots.forEach((entry, i) => {
    link({ x: mr.right - gr.left, y: anchorY(i, panelDots.length) }, { x: entry.x, y: entry.y }, '#6E8CFF', '', `right:${entry.panel.dataset.panel}`);
  });
  svg.innerHTML = parts.join('');
  applyFocusClasses();
}

const focusTarget = () => {
  const f = state.focus;
  if (!f) return { agentId: null, taskId: null, rightId: null };
  if (f.kind === 'agent') return { agentId: f.id, taskId: null, rightId: null };
  if (f.kind === 'task') {
    const item = (state.snap.breakdown || []).find(t => t.t === f.id);
    return { agentId: item?.agentId || null, taskId: f.id, rightId: null };
  }
  const model = state.models.get(f.id) || {};
  const agentId = model.type === 'report' ? model.agentId || null : model.producer || null;
  return { agentId, taskId: model.t || null, rightId: model.type || f.kind };
};

function applyFocusClasses() {
  const { agentId, taskId, rightId } = focusTarget();
  const on = !!(agentId || taskId || rightId);
  $('#rb-links')?.classList.toggle('is-focus', on);
  document.querySelectorAll('.rb-card').forEach(n => {
    const active = !!agentId && n.dataset.agent === agentId;
    n.classList.toggle('is-active', active);
    n.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.rb-trow').forEach(n => {
    const active = taskId ? n.dataset.t === taskId : !!agentId && n.dataset.agent === agentId;
    n.classList.toggle('is-active', active);
  });
  document.querySelectorAll('.rb-row').forEach(n => {
    const active = taskId ? n.dataset.t === taskId : !!agentId && n.dataset.agent === agentId;
    n.classList.toggle('is-active', active);
  });
  document.querySelectorAll('.rb-link').forEach(n => {
    const active = (!!agentId && n.dataset.link === `agent:${agentId}`) || (!!rightId && n.dataset.link === `right:${rightId}`);
    n.classList.toggle('is-active', active);
  });
  document.querySelectorAll('.rb-track').forEach(n => n.classList.toggle('is-active', !!agentId && n.dataset.track === agentId));
}

function setFocus(focus) {
  if (!focus) {
    state.focus = null;
    paintAnchor();
    applyFocusClasses();
    requestAnimationFrame(drawLinks);
    return;
  }
  state.focus = focus;
  const { agentId } = focusTarget();
  const track = (state.snap.tracks || []).find(t => t.id === agentId);
  const at = track?.events?.[0]?.at ?? track?.segments?.[0]?.from ?? null;
  state.focus = { ...focus, agentId, trackAt: at };
  paintAnchor();
  applyFocusClasses();
  requestAnimationFrame(drawLinks);
}

/* ---------------- 抽屉 / toast ---------------- */
function openDrawer(key) {
  const model = state.models.get(key);
  const drawer = $('#rb-drawer');
  const body = $('#rb-drawer-body');
  if (!model || !drawer || !body) return;
  $('#rb-drawer-title').textContent = model.type === 'report' ? `任务报告 ${model.t}` : `产物 ${model.t}`;
  const dl = model.type === 'report'
    ? `<dl><dt>任务</dt><dd>${esc(model.t)}</dd><dt>产出者</dt><dd>${esc(model.agentName || '')}</dd><dt>状态</dt><dd>${esc(label(model.status))}</dd></dl>`
    : `<dl><dt>任务</dt><dd>${esc(model.t)}</dd><dt>路径</dt><dd>${esc(model.path)}</dd><dt>类型</dt><dd>${esc(model.kind)}</dd><dt>产出者</dt><dd>${esc(model.producerName || '')}</dd><dt>大小</dt><dd>${esc(sizeText(model.size) || '未知')}</dd></dl>`;
  body.innerHTML = `${dl}<pre>${esc(model.type === 'report' ? model.summary : model.path)}</pre>`;
  drawer.classList.add('is-open');
  drawer.setAttribute('aria-hidden', 'false');
  $('#rb-scrim').classList.add('is-on');
}

function closeDrawer() {
  $('#rb-drawer')?.classList.remove('is-open');
  $('#rb-drawer')?.setAttribute('aria-hidden', 'true');
  $('#rb-scrim')?.classList.remove('is-on');
}

let toastTimer = null;
function toast(text) {
  const node = $('#rb-toast');
  if (!node) return;
  node.textContent = text;
  node.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-on'), 3000);
}

/* ---------------- 连接态 ---------------- */
function setConnected(ok) {
  state.connected = ok;
  const capsule = $('#rb-capsule');
  const text = $('#rb-capsule-text');
  if (!capsule || !text) return;
  capsule.dataset.state = ok ? (state.hung ? 'hung' : 'online') : 'offline';
  text.textContent = capsuleText(state.snap.counts || {}, { connected: ok, hung: state.hung });
}

/* ---------------- 筛选 ---------------- */
function applyFilter() {
  const f = state.filter;
  document.querySelectorAll('.rb-card').forEach(card => {
    const show = f === 'all' || card.dataset.status === f || (f === 'running' && card.dataset.status === 'hung');
    card.classList.toggle('is-hidden', !show);
  });
  document.querySelectorAll('.rb-chips .rb-chip').forEach(chip => {
    chip.setAttribute('aria-pressed', String(chip.dataset.filter === f));
  });
  requestAnimationFrame(drawLinks);
}

/* ---------------- 事件 ---------------- */
/* ---------------- 次级入口（AC-2 路线 A） ---------------- */
// 演示 / 拓扑 / 运营台 一律新开窗口：桌面壳里由壳开"次级视图"窗口（标题带离开标识），
// 普通浏览器里退化为 target="_blank" 新标签。两种情况下主视图都留在大盘，数据不丢。
function wireSecondaryNav() {
  document.addEventListener('click', e => {
    const link = e.target.closest('a[data-shell-secondary]');
    if (!link || e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const api = window.pywebview && window.pywebview.api;
    // 壳 API 不可用（普通浏览器 / 壳还没就绪）→ 不拦截，交给 target="_blank" 新标签
    if (!api || typeof api.open_secondary !== 'function') return;
    e.preventDefault();
    const path = link.getAttribute('data-shell-secondary');
    const fallback = () => window.open(link.href, '_blank', 'noopener');
    try {
      Promise.resolve(api.open_secondary(path)).then(
        result => { if (!result || result.ok !== true) fallback(); },
        () => fallback(),
      );
    } catch { fallback(); }
  });
}

function wire() {
  wireSecondaryNav();
  // 左栏卡：hover 联动 / click 选中锁定 / 键盘
  const cards = $('#rb-cards');
  // hover 跟随光标：只有 click 锁定后才让位，否则第一张卡会"粘住"整盘联动
  cards.addEventListener('mouseover', e => {
    const card = e.target.closest('.rb-card');
    if (!card || state.locked) return;
    setFocus({ kind: 'agent', id: card.dataset.agent });
  });
  cards.addEventListener('mouseleave', () => { if (!state.locked) setFocus(null); });
  // 点一次锁定（hover 过来的也算），再点同一张才取消；未锁定的 hover 不会被点击误清
  cards.addEventListener('click', e => {
    const card = e.target.closest('.rb-card');
    if (!card) return;
    const id = card.dataset.agent;
    const sameLocked = state.locked && state.focus?.kind === 'agent' && state.focus.id === id;
    if (sameLocked) {
      state.locked = false;
      setFocus(null);
    } else {
      state.locked = true;
      setFocus({ kind: 'agent', id });
    }
  });
  cards.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    moveFocus(e.key === 'ArrowDown' ? 1 : -1);
  });

  // 中栏 T 行 / 计数
  $('#rb-main').addEventListener('mouseover', e => {
    const row = e.target.closest('.rb-trow');
    if (!row || state.locked) return;
    setFocus({ kind: 'task', id: row.dataset.t });
  });
  $('#rb-main').addEventListener('click', e => {
    const row = e.target.closest('.rb-trow');
    if (row) { setFocus({ kind: 'task', id: row.dataset.t }); return; }
    const btn = e.target.closest('.rb-count');
    if (btn) revealPanel(btn.dataset.scroll);
  });

  // 右栏行 → 预览抽屉
  $('#rb-right').addEventListener('click', e => {
    const row = e.target.closest('.rb-row');
    if (!row) return;
    openDrawer(row.dataset.key);
    setFocus({ kind: row.dataset.kind, id: row.dataset.key });
  });

  // 泳道：事件点/轨道名/缩放/平移
  const tracks = $('#rb-tracks');
  tracks.addEventListener('click', e => {
    const name = e.target.closest('.rb-track-name');
    if (name) {
      state.solo = state.solo === name.dataset.solo ? null : name.dataset.solo;
      applySolo();
      return;
    }
    const ev = e.target.closest('.rb-ev');
    if (ev) {
      const t = ev.dataset.t;
      if (t) setFocus({ kind: 'task', id: t });
    }
  });
  tracks.addEventListener('wheel', e => {
    if (!state.domain) return;
    e.preventDefault();
    const span = state.domain.to - state.domain.from;
    const factor = e.deltaY < 0 ? 0.85 : 1.18;
    const next = Math.max(2000, Math.min(span * factor, 6 * 60 * 60 * 1000));
    const rect = tracks.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left - LABEL_W()) / Math.max(1, rect.width - LABEL_W())));
    const anchor = state.domain.from + span * x;
    setView({ from: anchor - next * x, to: anchor + next * (1 - x) });
  }, { passive: false });

  let drag = null;
  tracks.addEventListener('pointerdown', e => {
    if (!state.domain || e.target.closest('.rb-ev') || e.target.closest('.rb-track-name')) return;
    drag = { x: e.clientX, from: state.domain.from, to: state.domain.to, width: Math.max(1, tracks.clientWidth - LABEL_W()) };
    tracks.classList.add('is-panning');
  });
  window.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const shift = dx / drag.width * (drag.to - drag.from);
    setView({ from: drag.from - shift, to: drag.to - shift });
  });
  window.addEventListener('pointerup', () => { drag = null; tracks.classList.remove('is-panning'); });

  $('#rb-live').addEventListener('click', () => setView(null));

  // 顶栏
  $('#rb-refresh').addEventListener('click', () => { state.prev = null; load({ initial: true }); });
  $('#rb-hang').addEventListener('click', () => {
    state.hung = !state.hung;
    $('#rb-app').classList.toggle('is-hung', state.hung);
    $('#rb-hang').setAttribute('aria-pressed', String(state.hung));
    setConnected(state.connected !== false);
  });

  // 筛选
  document.querySelectorAll('.rb-chips .rb-chip').forEach(chip => {
    chip.addEventListener('click', () => { state.filter = chip.dataset.filter; applyFilter(); });
  });

  // 小屏右栏 Tab
  document.querySelectorAll('.rb-tabs .rb-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const right = $('#rb-right');
      const tab = btn.dataset.tab;
      const already = right.classList.contains('is-open') && !$(`.rb-panel[data-panel="${tab}"]`)?.dataset.hidden;
      right.classList.toggle('is-open', !already);
      document.querySelectorAll('.rb-panel').forEach(p => { p.dataset.hidden = String(p.dataset.panel !== tab); });
      document.querySelectorAll('.rb-tabs .rb-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)));
      requestAnimationFrame(drawLinks);
    });
  });

  // 运行切换
  $('#rb-run').addEventListener('change', e => {
    state.runId = e.target.value || null;
    state.view = null;
    state.prev = null;
    load({ initial: true });
  });

  // 抽屉关闭
  $('#rb-drawer-close').addEventListener('click', closeDrawer);
  $('#rb-scrim').addEventListener('click', closeDrawer);

  // 键盘：↑↓ 切卡，Esc 清选中/关抽屉
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if ($('#rb-drawer')?.classList.contains('is-open')) return closeDrawer();
      state.locked = false;
      setFocus(null);
      return;
    }
    if (e.target.closest?.('input,select,textarea')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (document.activeElement?.closest('.rb-cards')) return;
      e.preventDefault();
      moveFocus(e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1);
    }
  });

  new ResizeObserver(() => requestAnimationFrame(drawLinks)).observe($('#rb-grid'));
  window.addEventListener('resize', () => requestAnimationFrame(drawLinks));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
}

function moveFocus(delta) {
  const cards = [...document.querySelectorAll('.rb-card')].filter(c => !c.classList.contains('is-hidden'));
  if (!cards.length) return;
  const idx = cards.findIndex(c => c.dataset.agent === state.focus?.id);
  const next = cards[Math.min(cards.length - 1, Math.max(0, (idx < 0 ? -1 : idx) + delta))];
  if (!next) return;
  state.locked = true;
  setFocus({ kind: 'agent', id: next.dataset.agent });
  next.scrollIntoView({ block: 'nearest' });
  next.focus?.({ preventScroll: true });
}

function revealPanel(which) {
  const right = $('#rb-right');
  if (window.innerWidth <= 1280 && right) {
    right.classList.add('is-open');
    document.querySelectorAll('.rb-panel').forEach(p => { p.dataset.hidden = String(p.dataset.panel !== which); });
  }
  const panel = $(`#rb-${which}-card`);
  if (!panel) return;
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  panel.classList.add('rb-new-flash');
  setTimeout(() => panel.classList.remove('rb-new-flash'), 800);
}

/* ---------------- 启动 ---------------- */
function schedule() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    if (document.hidden || state.hung) { schedule(); return; }
    await load();
    schedule();
  }, REFRESH_MS);
}

render(state.snap);
wire();
setConnected(true);
load({ initial: true }).finally(schedule);
