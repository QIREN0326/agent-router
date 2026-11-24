// OWNER: FACTORY
// L2 接线端到端验收探针：真起 router.mjs（生产派发路径），用 echo 类假 agent 派 3 单
// （意图 code / page / quick），校验终态 done + run-store 事件链完整 + 意图/选臂已记账。
// 只读探针：只创建本机临时 repo/data，不写任何生产数据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = 'D:/HermesData/agent-router-fork';
const OUT_DIR = 'D:/HermesData/cache/lv3_work/l2_run';
const RUN_ROOT = path.join(OUT_DIR, 'data');
// repo 必须放系统临时目录：D:/HermesData 上层是 git 仓库，git status 会向上遍历到巨量未跟踪文件
const REPO = path.join(os.tmpdir(), 'l2-wireup-repo');

fs.rmSync(RUN_ROOT, { recursive: true, force: true });
fs.rmSync(REPO, { recursive: true, force: true });
fs.mkdirSync(REPO, { recursive: true });
fs.mkdirSync(RUN_ROOT, { recursive: true });

const child = spawn(process.execPath,
  [path.join(ROOT, 'router.mjs'), 'l2 go', '--chat', '--repo', REPO, '--agents', 'code,page,quick', '--data', RUN_ROOT],
  { env: { ...process.env, AGENT_ROUTER_TEST_AGENTS: path.join(ROOT, 'scripts', 'l2-fake-agents.mjs'), ROUTER_BACKEND: 'memory' }, windowsHide: true });

let out = '';
child.stdout.on('data', d => out += d);
child.stderr.on('data', d => out += d);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const thread = () => { try { return fs.readFileSync(path.join(RUN_ROOT, 'threads', 'manager.jsonl'), 'utf8'); } catch { return ''; } };
const boardOf = () => { try { return JSON.parse(fs.readFileSync(path.join(RUN_ROOT, 'board.json'), 'utf8')); } catch { return { tasks: [] }; } };

let finalSeen = false;
for (let i = 0; i < 120; i++) {
  await sleep(500);
  if (/FINAL: l2 three done/.test(thread())) { finalSeen = true; break; }
}
await sleep(500);

const board = boardOf();
const tasks = (board.tasks || []).map(t => ({ id: t.id, title: t.title, assignee: t.assignee, status: t.status, result: t.result }));
const runsDir = path.join(RUN_ROOT, 'runs');
const runs = [];
if (fs.existsSync(runsDir)) {
  for (const d of fs.readdirSync(runsDir, { withFileTypes: true }).filter(x => x.isDirectory())) {
    const dir = path.join(runsDir, d.name);
    let meta = null; let events = [];
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')); } catch {}
    try { events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)); } catch {}
    runs.push({
      runId: d.name,
      state: meta?.state || null,
      intent: meta?.meta?.intent || null,
      seat: meta?.meta?.seat || null,
      settings_backend: meta?.meta?.settings_backend || null,
      events: events.map(e => e.type),
      event_detail: events.map(e => ({ type: e.type, payload: e.payload })),
      selfConsistent: events.every(e => e.runId === (meta?.runId || d.name))
    });
  }
}

const CHAIN = ['intent', 'route', 'dispatch', 'session_end', 'terminal'];
const perTask = tasks.map(t => {
  const r = runs.find(x => x.runId.startsWith(`${t.id}-`));
  return {
    task: t.id, title: t.title, assignee: t.assignee, status: t.status, result: t.result,
    runId: r?.runId || null, run_state: r?.state || null, intent: r?.intent || null,
    settings_backend: r?.settings_backend || null,
    chain_ok: !!r && CHAIN.every(k => r.events.includes(k)),
    seq_ok: !!r && CHAIN.every((k, i) => r.events[i] === k),
    self_consistent: r?.selfConsistent ?? false
  };
});

const gateRow = runs.find(x => x.events.includes('route'))?.event_detail?.find(e => e.type === 'route')?.payload?.gate || null;
const summary = {
  at: new Date().toISOString(),
  final_seen: finalSeen,
  tasks_done: perTask.filter(x => x.status === 'done').length,
  runs: runs.length,
  per_task: perTask,
  gate: gateRow,
  route_events: runs.map(r => r.event_detail.find(e => e.type === 'route')?.payload || null),
  ok: finalSeen && perTask.length === 3 && perTask.every(x => x.status === 'done' && x.chain_ok && x.seq_ok && x.self_consistent)
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'l2_e2e_evidence.json'), JSON.stringify(summary, null, 1));
fs.writeFileSync(path.join(OUT_DIR, 'router_e2e.stdout.log'), out, 'utf8');

try { child.kill(); } catch {}
await sleep(1500);
try { if (!child.killed) child.kill('SIGKILL'); } catch {}

console.log(JSON.stringify({ ok: summary.ok, final_seen: summary.final_seen, tasks_done: summary.tasks_done, runs: summary.runs, per_task: perTask.map(x => `${x.task}:${x.status}:${x.intent}:${x.run_state}:chain=${x.chain_ok}`) }, null, 1));
process.exit(summary.ok ? 0 : 1);
