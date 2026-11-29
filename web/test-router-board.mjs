// 协作大盘 · 规格 v1 单测：快照投影、状态色唯一真源、8 轨泳道、只读页面与零写静态检查。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './server.mjs';
import { createStatusServer } from './router-status.mjs';
import {
  AGENT_ORDER, AGENTS, MAIN_TRACK, STATUS, TOKENS,
  agentMeta, taskStatus, reportStatus, snapshotFrom, countsOf, timeDomain, pickRun, capsuleText, newReplies, replyKey,
} from './router-board.mjs';

const task = (id, assignee, status, extra = {}) => ({
  id, title: `任务 ${id}`, assignee, status, created_at: '2026-11-28T10:00:00.000Z', ...extra,
});

function board() {
  return {
    seq: { task: 9, msg: 0 },
    tasks: [
      task('T1', 'devin', 'in_progress', { started_at: '2026-11-28T10:00:05.000Z' }),
      task('T2', 'codex', 'done', {
        started_at: '2026-11-28T10:00:10.000Z', finished_at: '2026-11-28T10:01:00.000Z',
        result: '海外评论与评分分析完成，覆盖率 96%。',
        artifacts: ['data/ratings.csv', { path: 'research/voice.json', size: 2048 }],
      }),
      task('T3', 'opencode', 'failed', { started_at: '2026-11-28T10:01:10.000Z', finished_at: '2026-11-28T10:02:00.000Z' }),
      task('T4', 'zcode', 'pending'),
      task('T5', 'dsh', 'paused'),
      task('T6', 'herdr', 'done', { started_at: '2026-11-28T10:02:10.000Z', finished_at: '2026-11-28T10:03:00.000Z' }),
      task('T7', 'cindy', 'done', { result: '口径对齐与终审通过。' }),
      task('T8', 'claude', 'in_progress', { started_at: '2026-11-28T10:03:10.000Z' }),
      task('T9', 'gemini', 'pending'),
    ],
    messages: [],
  };
}

const detail = () => ({
  id: 'web-demo-1',
  goal: '智能广搜 · 国内外竞品研判与报告交付',
  status: 'running',
  settings: { main: 'claude', repo: 'D:/demo/lock-research' },
  board: board(),
});

test('状态色唯一真源：运行绿/完成灰/失败红/待执行蓝灰虚线/挂起琥珀', () => {
  assert.equal(STATUS.running.color, '#22C55E');
  assert.equal(STATUS.done.color, '#8B93B0');
  assert.equal(STATUS.failed.color, '#EF4444');
  assert.equal(STATUS.queued.color, '#5B6B9C');
  assert.equal(STATUS.queued.dashed, true);
  assert.equal(STATUS.hung.color, '#F59E0B');
  assert.equal(STATUS.pending.color, '#F59E0B');
  assert.match(STATUS.running.glow, /rgba\(34,197,94/);
  assert.equal(TOKENS.bg0, '#0B0E1A');
});

test('board 任务状态映射：in_progress/pending/paused 全覆盖且不落空', () => {
  assert.equal(taskStatus({ status: 'in_progress' }), 'running');
  assert.equal(taskStatus({ status: 'done' }), 'done');
  assert.equal(taskStatus({ status: 'failed' }), 'failed');
  assert.equal(taskStatus({ status: 'pending' }), 'queued');
  assert.equal(taskStatus({ status: 'paused' }), 'hung');
  assert.equal(taskStatus({ status: 'blocked' }), 'hung');
  assert.equal(taskStatus({ status: '什么鬼' }), 'queued');
  assert.equal(taskStatus({}), 'queued');
  assert.equal(reportStatus({ status: 'done' }), 'done');
  assert.equal(reportStatus({ status: 'in_progress' }), 'pending');
});

test('未知成员派生稳定身份，不丢卡不报错', () => {
  const meta = agentMeta('gemini');
  assert.equal(meta.name, 'Gemini');
  assert.equal(meta.id, 'gemini');
  assert.equal(agentMeta('gemini').color, meta.color);
  assert.equal(agentMeta('devin').model, 'teve-1.5');
  assert.equal(agentMeta('').id, 'unknown');
});

test('Snapshot 投影：7 位默认成员恒定 → 追加额外成员，主代理本人不占子卡', () => {
  const snap = snapshotFrom({ detail: detail(), runs: [], now: Date.parse('2026-11-28T10:04:00.000Z') });
  assert.equal(snap.spec, 'v1');
  assert.equal(snap.repo, 'D:/demo/lock-research');
  assert.equal(snap.main.name, 'Claude Code');
  assert.equal(snap.main.online, true);
  // 7 位默认 + gemini 追加；claude 是主代理，不进子 Agent 卡
  assert.deepEqual(snap.agents.slice(0, 7).map(a => a.id), AGENT_ORDER);
  assert.equal(snap.agents.length, 8);
  assert.equal(snap.agents.at(-1).id, 'gemini');
  assert.ok(!snap.agents.some(a => a.id === 'claude'));
  // 拆解表包含主代理自己那条
  assert.equal(snap.breakdown.length, 9);
});

test('计数一律数组长度（不手写数字）', () => {
  const snap = snapshotFrom({ detail: detail(), now: 0 });
  const c = snap.counts;
  assert.equal(c.total, 9);
  assert.equal(c.running, 2);   // T1 devin + T8 claude
  assert.equal(c.done, 3);      // T2 / T6 / T7
  assert.equal(c.failed, 1);    // T3
  assert.equal(c.queued, 3);    // T4 + T5(挂起) + T9
  assert.equal(c.artifacts, snap.artifacts.length);
  assert.equal(c.reports, snap.reports.length);
  assert.equal(c.artifacts, 2);
  assert.equal(c.reports, 2);   // T2 / T7 有 result；T6 没有
  assert.equal(c.agents, snap.agents.length);
  assert.deepEqual(countsOf(snap), c);
});

test('产物 / 报告只从回包里来，类型与产出者可追溯', () => {
  const snap = snapshotFrom({ detail: detail(), now: 0 });
  assert.deepEqual(snap.artifacts.map(a => a.path), ['data/ratings.csv', 'research/voice.json']);
  assert.deepEqual(snap.artifacts.map(a => a.kind), ['csv', 'json']);
  assert.equal(snap.artifacts[0].producer, 'codex');
  assert.equal(snap.artifacts[1].size, 2048);
  assert.ok(snap.artifacts.every(a => a.type === 'artifact'));
  assert.ok(snap.reports.every(r => r.type === 'report' && r.summary));
  assert.deepEqual(snap.reports.map(r => r.t), ['T2', 'T7']);
  assert.equal(snap.reports[0].status, 'done');
  assert.equal(snap.reports[0].agentId, 'codex');
});

test('泳道 8 轨起步：主代理打头，7 位成员各一轨，颜色按规格', () => {
  const snap = snapshotFrom({ detail: detail(), now: Date.parse('2026-11-28T10:04:00.000Z') });
  assert.ok(snap.tracks.length >= 8);
  assert.equal(snap.tracks[0].id, 'main');
  assert.equal(snap.tracks[0].color, MAIN_TRACK.color);
  assert.equal(MAIN_TRACK.color, '#F97362');
  assert.deepEqual(snap.tracks.slice(1, 8).map(t => t.id), AGENT_ORDER);
  assert.equal(AGENTS.zcode.color, '#3B82F6');
  assert.equal(AGENTS.opencode.color, '#F59E0B');
  assert.equal(AGENTS.dsh.color, '#6366F1');
  // 事件语义：派发 ○ / 回包 ◆
  const devin = snap.tracks.find(t => t.id === 'devin');
  assert.equal(devin.events.filter(e => e.kind === 'dispatch').length, 1);
  assert.equal(devin.segments.length, 1);
  const codex = snap.tracks.find(t => t.id === 'codex');
  assert.deepEqual(codex.events.map(e => e.kind), ['dispatch', 'return']);
});

test('空数据：仍是 7 卡 + 8 轨，计数全 0，泳道无时间窗', () => {
  const snap = snapshotFrom({});
  assert.equal(snap.agents.length, 7);
  assert.equal(snap.tracks.length, 8);
  assert.deepEqual(snap.artifacts, []);
  assert.deepEqual(snap.reports, []);
  assert.equal(snap.counts.total, 0);
  assert.equal(snap.counts.artifacts, 0);
  assert.equal(snap.counts.reports, 0);
  assert.equal(snap.main.online, false);
  assert.equal(timeDomain(snap.tracks), null);
  assert.equal(capsuleText(snap.counts), '协作中 0 执行完成 0 任务 0 已完成 0 个任务执行中');
  assert.equal(capsuleText(snap.counts, { hung: true }), '已挂起 · 动画暂停');
  assert.equal(capsuleText(snap.counts, { connected: false }), '连接断开·重试中…');
});

test('默认运行优先进行中，其次最新', () => {
  assert.equal(pickRun([]), null);
  const runs = [
    { id: 'old', live: false, mtime: 1 },
    { id: 'new', live: false, mtime: 9 },
    { id: 'live', live: true, mtime: 2 },
  ];
  assert.equal(pickRun(runs).id, 'live');
  assert.equal(pickRun(runs.filter(r => !r.live)).id, 'new');
});

test('新回包检测：产物看路径、报告看摘要，重复不触发', () => {
  const base = { artifacts: [{ type: 'artifact', t: 'T1', path: 'a.json' }], reports: [{ type: 'report', t: 'T1', summary: 'ok' }] };
  assert.deepEqual(newReplies(base, base), []);
  const next = {
    artifacts: [...base.artifacts, { type: 'artifact', t: 'T2', path: 'b.md' }],
    reports: [...base.reports, { type: 'report', t: 'T2', summary: '新报告' }],
  };
  const added = newReplies(base, next);
  assert.equal(added.length, 2);
  assert.equal(added[0].path, 'b.md');
  assert.equal(added[1].summary, '新报告');
  assert.equal(replyKey(added[0]), 'a:T2:b.md');
  assert.equal(replyKey(added[1]), 'r:T2:新报告');
});

/* ---------------- HTTP：页面与静态资源 ---------------- */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'router-board-test-'));
  const app = createApp({ dataDir: path.join(root, 'data'), launch: () => { throw new Error('大盘测试不启动进程'); } });
  t.after(async () => {
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { app, root };
}

async function serve(t) {
  const { app, root } = fixture(t);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${app.server.address().port}`, root };
}

test('GET /router-board 200 且带齐三栏 + 底部泳道钩子', async t => {
  const { base } = await serve(t);
  const res = await fetch(`${base}/router-board`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  for (const hook of [
    'id="rb-cards"', 'id="rb-main"', 'id="rb-links"', 'id="rb-artifacts"', 'id="rb-reports"',
    'id="rb-tracks"', 'id="rb-axis"', 'id="rb-run"', 'id="rb-hang"',
    '时间泳道', '执行顺位', '结果去向', '模型健康：不调用 Agent',
    '/router-board.css', '/router-board-page.mjs',
  ]) assert.ok(html.includes(hook), `页面缺少 ${hook}`);
  assert.ok(!/<form/i.test(html), '只读大盘不应有表单');
});

test('静态资源与共享投影模块 200 + 正确 MIME', async t => {
  const { base } = await serve(t);
  const css = await fetch(`${base}/router-board.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const cssText = await css.text();
  for (const token of ['#0B0E1A', '#22C55E', '#8B93B0', '#EF4444', '#5B6B9C', '#F59E0B', '--rb-track-h']) {
    assert.ok(cssText.includes(token), `样式缺少 ${token}`);
  }
  assert.match(cssText, /grid-template-columns:\s*64px 300px minmax\(460px, 1fr\) 320px/, '三栏栅格需按规格 64|300|1fr|320');

  for (const [url, needle] of [['/router-board.mjs', 'export function snapshotFrom'], ['/router-board-page.mjs', 'snapshotFrom']]) {
    const res = await fetch(`${base}${url}`);
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type'), /javascript/, url);
    assert.ok((await res.text()).includes(needle), `${url} 内容异常`);
  }
});

test('只读边界：POST /router-board 403，/api/runs 仍照常', async t => {
  const { base } = await serve(t);
  const post = await fetch(`${base}/router-board`, { method: 'POST', body: '{}' });
  assert.equal(post.status, 403);
  assert.match((await post.json()).error, /read-only/i);
  const runs = await fetch(`${base}/api/runs`);
  assert.equal(runs.status, 200);
  assert.ok(Array.isArray(await runs.json()));
});

test('零写静态检查：大盘文件无表单、无写方法取数', () => {
  const files = ['web/router-board.mjs', 'web/public/router-board-page.mjs', 'web/public/router-board.html'];
  for (const f of files) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!/<form/i.test(src), `${f} 含 <form`);
    assert.ok(!/method\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/i.test(src), `${f} 含写方法`);
  }
  const page = fs.readFileSync(new URL('../web/public/router-board-page.mjs', import.meta.url), 'utf8');
  for (const m of page.matchAll(/fetch\(([^)]*)\)/g)) {
    assert.ok(!/method\s*:/i.test(m[1]), `页面 fetch 不应带 method：${m[1].slice(0, 60)}`);
  }
});

/* ---------------- HTTP：exe 走 createStatusServer（L19 修复路径） ---------------- */
function statusFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'router-board-status-'));
  const dataDir = path.join(root, 'data');
  const runDir = path.join(dataDir, 'web-fixture-1');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
    id: 'web-fixture-1', goal: '大盘只读冒烟', mode: 'goal', status: 'finished',
    settings: detail().settings, startedAt: 1700000000000
  }));
  fs.writeFileSync(path.join(runDir, 'board.json'), JSON.stringify(board()));
  const srv = createStatusServer({
    client: { isStub: true, query: async () => ({ rows: [] }), end: async () => {} },
    port: 0, dataDir
  });
  t.after(async () => {
    srv.closeAllConnections();
    if (srv.listening) await new Promise(resolve => srv.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return srv;
}

async function serveStatus(t) {
  const srv = statusFixture(t);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${srv.address().port}` };
}

test('exe 路径：createStatusServer 提供 /router-board 200 + 三栏钩子', async t => {
  const { base } = await serveStatus(t);
  const res = await fetch(`${base}/router-board`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  for (const hook of ['id="rb-cards"', 'id="rb-main"', 'id="rb-tracks"', 'id="rb-axis"', '/router-board.css', '/router-board-page.mjs']) {
    assert.ok(html.includes(hook), `页面缺少 ${hook}`);
  }
  assert.ok(!/<form/i.test(html));
});

test('exe 路径：大盘静态资源与投影模块 200 + 正确 MIME', async t => {
  const { base } = await serveStatus(t);
  for (const [url, mime, needle] of [
    ['/router-board.css', /text\/css/, '#0B0E1A'],
    ['/router-board-page.mjs', /javascript/, 'snapshotFrom'],
    ['/router-board.mjs', /javascript/, 'export function snapshotFrom'],
  ]) {
    const res = await fetch(`${base}${url}`);
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type'), mime, url);
    assert.ok((await res.text()).includes(needle), `${url} 内容异常`);
  }
});

test('exe 路径：/api/runs 与 /api/runs/:id 只读投影，写入端点不映射', async t => {
  const { base } = await serveStatus(t);
  const runs = await fetch(`${base}/api/runs`);
  assert.equal(runs.status, 200);
  const list = await runs.json();
  assert.ok(Array.isArray(list));
  assert.equal(list[0].id, 'web-fixture-1');
  assert.equal(list[0].summary.total, 9);
  assert.equal(list[0].live, false);

  const one = await fetch(`${base}/api/runs/web-fixture-1`);
  assert.equal(one.status, 200);
  const d = await one.json();
  assert.equal(d.id, 'web-fixture-1');
  assert.equal(d.board.tasks.length, 9);
  assert.equal(d.settings.main, 'claude');
  assert.equal((await fetch(`${base}/api/runs/web-fixture-1/task/T1/cancel`)).status, 404);
  assert.equal((await fetch(`${base}/api/runs/%2e%2e`)).status, 404);
});

test('exe 路径：只读边界——POST 大盘页与 /api/runs 均 405', async t => {
  const { base } = await serveStatus(t);
  for (const url of ['/router-board', '/router-board.css', '/api/runs', '/api/runs/web-fixture-1']) {
    const res = await fetch(`${base}${url}`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 405, url);
    assert.match((await res.json()).error, /read-only/i, url);
  }
});

test('SEA 清单包含大盘资产：router-exe 解包与 sea-config 打包两处同步', () => {
  const exe = fs.readFileSync(new URL('../bin/router-exe.mjs', import.meta.url), 'utf8');
  const cfg = JSON.parse(fs.readFileSync(new URL('../bin/sea-config.json', import.meta.url), 'utf8'));
  const assets = [
    'web/router-board.mjs', 'web/public/router-board.html', 'web/public/router-board.css',
    'web/public/router-board-page.mjs',
    // 只读壳次级入口"拓扑"也要随 exe 打包，否则 exe 侧 /flow 是 404
    'web/public/flow.html', 'web/public/flow.css', 'web/public/flow.js',
  ];
  for (const a of assets) {
    assert.ok(exe.includes("'" + a + "'"), `router-exe.mjs SEA_ASSETS 缺少 ${a}`);
    assert.ok(Object.hasOwn(cfg.assets, a), `sea-config.json assets 缺少 ${a}`);
  }
});

/* ---------------- AC-2：站内导航不得劫持主视图 ---------------- */
test('AC-2：演示/拓扑/运营台 都是新开窗口入口，主视图不留在同窗口', async t => {
  const { base } = await serve(t);
  const html = await (await fetch(`${base}/router-board`)).text();
  const rail = html.slice(html.indexOf('<nav class="rb-rail"'), html.indexOf('</nav>'));
  const links = [...rail.matchAll(/<a\s[^>]*href="([^"]+)"[^>]*>/g)].map(m => m[0]);
  for (const href of ['/', '/flow', '/router-ops']) {
    const tag = links.find(l => l.includes(`href="${href}"`));
    assert.ok(tag, `左轨缺少 ${href} 入口`);
    assert.ok(/target="_blank"/.test(tag), `${href} 入口缺 target="_blank"（会被主视图劫持）`);
    assert.ok(/rel="noopener noreferrer"/.test(tag), `${href} 入口缺 rel=noopener`);
    assert.ok(/data-shell-secondary="/.test(tag), `${href} 入口缺 data-shell-secondary（壳次级窗口）`);
  }
  // 现行仍是主视图本身
  const current = links.find(l => l.includes('href="/router-board"'));
  assert.ok(current && !/target="_blank"/.test(current), '现行入口不应是新窗口');
});

test('AC-2：大盘页脚本带次级入口接管逻辑（壳 API 优先，浏览器退化新标签）', () => {
  const page = fs.readFileSync(new URL('../web/public/router-board-page.mjs', import.meta.url), 'utf8');
  assert.ok(page.includes('data-shell-secondary'), '大盘页脚本未接管次级入口');
  assert.ok(page.includes('open_secondary'), '大盘页脚本未调用壳的 open_secondary');
  assert.ok(page.includes("window.open(link.href, '_blank'"), '壳 API 不可用时未退化到新标签');
});

test('AC-2：只读壳的次级入口"拓扑"在状态服务上可达（/flow 不再 404）', async t => {
  const { base } = await serveStatus(t);
  for (const [url, mime, needle] of [
    ['/flow', /text\/html/, '协作拓扑'],
    ['/flow.css', /text\/css/, 'fx-'],
    ['/flow.js', /javascript/, 'api/runs'],
  ]) {
    const res = await fetch(`${base}${url}`);
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type'), mime, url);
    assert.ok((await res.text()).includes(needle), `${url} 内容异常`);
  }
  const post = await fetch(`${base}/flow`, { method: 'POST', body: '{}' });
  assert.equal(post.status, 405, 'POST /flow 应 405');
});
