#!/usr/bin/env node
// R2 · 漂移重解析探针（只读）
// 注入 5 个过期 pane 快照（旧 pane_id），验证席位解析 100% 重新解析到 live pane 或显式降级，
// 绝不复用快照里的 pane_id。对照组 = 「缓存旧快照」的朴素解析器（会返回 stale，证明注入有效）。
// 用法：node scripts/r2_drift_probe.mjs [--out <json>] [--herdr <path>]
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseAgentList } from '../lib/herdr.mjs';
import { resolveSeat, REGISTRY_V2 } from '../core/provider-registry-v2.mjs';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const OUT = opt('out', null);
const HERDR = opt('herdr', 'herdr');

async function liveAgents() {
  const { stdout } = await execFileAsync(HERDR, ['agent', 'list'], { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  return parseAgentList(stdout);
}

const live = await liveAgents();
if (!live.length) { console.error('EMPTY_LIVE_LIST'); process.exit(2); }

// 过期快照：把 live pane id 末位改写成已不存在的历史 id（模拟 pane 被重排/关闭后的旧快照）
const staleId = paneId => {
  const m = String(paneId).match(/^(.*?)([A-Za-z0-9])$/);
  return m ? `${m[1]}${m[2] === 'Z' ? 'Y' : 'Z'}` : `${paneId}-old`;
};

const seats = ['opencode', 'kilo', 'omp', 'cline', 'pi'].filter(s => REGISTRY_V2.seats[s]);
const livePaneIds = new Set(live.map(a => a.paneId));
const snapshots = seats.map((seat, i) => {
  const livePane = live.find(a => a.agent === seat);
  return {
    seat,
    index: i + 1,
    stalePaneId: livePane ? staleId(livePane.paneId) : `w1:pSTALE${i + 1}`,
    staleAgentStatus: 'idle',
    capturedAt: '2026-11-22T18:00:00Z',
    note: 'pane 重排前的旧快照（本轮已不存在）'
  };
});
for (const s of snapshots) s.staleGone = !livePaneIds.has(s.stalePaneId);

// 对照组：缓存快照的朴素解析器（只查快照，不查 live）
const naiveResolve = snap => ({ seat: snap.seat, paneId: snap.stalePaneId, fallback: false, source: 'stale-snapshot-cache' });

const results = snapshots.map(snap => {
  const naive = naiveResolve(snap);
  const real = resolveSeat(snap.seat, { live, intent: 'r2 drift re-resolve' });
  const pane = real.paneId ? live.find(a => a.paneId === real.paneId) : null;
  let outcome;
  if (!real.seat) outcome = 'degraded';
  else if (real.fallback) outcome = 'fallback';
  else outcome = 'resolved';
  const correct = outcome === 'degraded'
    ? !!real.error && real.paneId === null
    : !!pane && pane.agent === real.seat && !livePaneIds.has(snap.stalePaneId) && real.paneId !== snap.stalePaneId;
  return {
    seat: snap.seat,
    stalePaneId: snap.stalePaneId,
    staleGone: snap.staleGone,
    naive: { paneId: naive.paneId, reusedStale: naive.paneId === snap.stalePaneId, source: naive.source },
    real: { seat: real.seat, paneId: real.paneId, fallback: real.fallback, fallbackFrom: real.fallbackFrom ?? null, skipped: real.skipped, strategy: real.strategy, error: real.error ?? null },
    outcome,
    correct
  };
});

const summary = {
  ok: results.every(r => r.correct && r.staleGone) && results.filter(r => r.naive.reusedStale).length === results.length,
  injected: snapshots.length,
  evaluated: results.length,
  correct: results.filter(r => r.correct).length,
  resolvedRate: `${results.filter(r => r.correct).length}/${results.length}`,
  outcomes: results.reduce((acc, r) => { acc[r.outcome] = (acc[r.outcome] || 0) + 1; return acc; }, {}),
  staleNeverReused: results.every(r => !r.real.paneId || r.real.paneId !== r.stalePaneId),
  naiveBaselineReusedAll: results.every(r => r.naive.reusedStale),
  liveCount: live.length,
  liveSeats: [...new Set(live.map(a => a.agent))]
};
const evidence = {
  at: new Date().toISOString(),
  source: `herdr agent list（只读，${live.length} pane）`,
  summary,
  live: live.map(a => ({ paneId: a.paneId, agent: a.agent, agentStatus: a.agentStatus, focused: a.focused })),
  snapshots,
  results
};
const outPath = OUT || path.join(process.cwd(), 'r2_seat_drift.json');
fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ...summary, outPath }, null, 2));
process.exit(summary.ok ? 0 : 1);
