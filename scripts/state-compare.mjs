#!/usr/bin/env node
// 影子读对拍（M2 · spec M2③ / S3 尺）：旧 Board 快照（board.json）vs 新状态源（state.json）。
// Alma original。
//
// 用法：
//   node scripts/state-compare.mjs --legacy <board.json> --next <alma-state目录或state.json>
//   node scripts/state-compare.mjs ... --whitelist docs/whitelists/state-compare.json
//   node scripts/state-compare.mjs ... --json
//
// 判据：diff=0（或全部差异在白名单内）→ exit 0；否则 exit 1 并列出差异。
// 白名单条目：{ "kind": "task|message|finished", "id": "T1", "field": "updated_at", "reason": "...", "signed": "…" }
// 白名单只豁免「字段级」差异；缺件（task/message 整条缺失）永不豁免（丢了状态就是丢了）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

/** 时间戳类字段默认豁免比对（两套存储各自落盘时钟，比对以状态语义为准）。 */
const VOLATILE_FIELDS = new Set(['updated_at', 'updated_by', 'created_at', 'ts', 'started_at', 'finished_at', 'at']);

function loadSnapshot(p) {
  const file = fs.statSync(p).isDirectory() ? path.join(p, 'state.json') : p;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function compareTasks(legacy, next, whitelist, problems) {
  const nextById = new Map(next.tasks.map(t => [t.id, t]));
  for (const t of legacy.tasks) {
    const n = nextById.get(t.id);
    if (!n) { problems.push({ kind: 'task', id: t.id, field: '*', detail: '新状态源缺此任务（不许白名单豁免）' }); continue; }
    nextById.delete(t.id);
    for (const field of Object.keys(t)) {
      if (VOLATILE_FIELDS.has(field)) continue;
      if (JSON.stringify(t[field]) !== JSON.stringify(n[field])) {
        const wl = whitelist.find(w => w.kind === 'task' && w.id === t.id && w.field === field && w.reason);
        if (!wl) problems.push({ kind: 'task', id: t.id, field, detail: `旧=${JSON.stringify(t[field])?.slice(0, 80)} 新=${JSON.stringify(n[field])?.slice(0, 80)}` });
      }
    }
    for (const field of Object.keys(n)) {
      if (VOLATILE_FIELDS.has(field) || field in t) continue;
      const wl = whitelist.find(w => w.kind === 'task' && w.id === t.id && w.field === field && w.reason);
      if (!wl) problems.push({ kind: 'task', id: t.id, field, detail: `新状态源多出字段（未登记白名单）` });
    }
  }
  for (const t of nextById.values()) problems.push({ kind: 'task', id: t.id, field: '*', detail: '新状态源多出任务（不许白名单豁免）' });
}

function compareMessages(legacy, next, whitelist, problems) {
  const nextById = new Map(next.messages.map(m => [m.id, m]));
  for (const m of legacy.messages) {
    const n = nextById.get(m.id);
    if (!n) { problems.push({ kind: 'message', id: m.id, field: '*', detail: '新状态源缺此消息（不许白名单豁免）' }); continue; }
    nextById.delete(m.id);
    for (const field of ['from', 'to', 'content', 'task_id', 'read']) {
      if (JSON.stringify(m[field]) !== JSON.stringify(n[field])) {
        const wl = whitelist.find(w => w.kind === 'message' && w.id === m.id && w.field === field && w.reason);
        if (!wl) problems.push({ kind: 'message', id: m.id, field, detail: `旧=${JSON.stringify(m[field])?.slice(0, 80)} 新=${JSON.stringify(n[field])?.slice(0, 80)}` });
      }
    }
  }
  for (const m of nextById.values()) problems.push({ kind: 'message', id: m.id, field: '*', detail: '新状态源多出消息（不许白名单豁免）' });
}

export function compare(legacySnap, nextSnap, whitelist = []) {
  const problems = [];
  compareTasks(legacySnap, nextSnap, whitelist, problems);
  compareMessages(legacySnap, nextSnap, whitelist, problems);
  const lf = legacySnap.finished || null;
  const nf = nextSnap.finished || null;
  const strip = finished => {
    if (!finished) return null;
    const out = { ...finished };
    for (const f of VOLATILE_FIELDS) delete out[f]; // at 等时钟字段不参与对拍
    return out;
  };
  if (JSON.stringify(strip(lf)) !== JSON.stringify(strip(nf))) {
    const wl = whitelist.find(w => w.kind === 'finished' && w.reason);
    if (!wl) problems.push({ kind: 'finished', id: '-', field: 'finished', detail: `旧=${JSON.stringify(lf)} 新=${JSON.stringify(nf)}` });
  }
  return { ok: problems.length === 0, problems, compared: { tasks: legacySnap.tasks?.length ?? 0, messages: legacySnap.messages?.length ?? 0 } };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const legacyPath = opt('--legacy', path.join(HERE, '..', 'data', 'board.json'));
  const nextPath = opt('--next', path.join(HERE, '..', 'data', 'alma-state'));
  const whitelistPath = opt('--whitelist', path.join(HERE, '..', 'docs', 'whitelists', 'state-compare.json'));
  let whitelist = [];
  try { whitelist = JSON.parse(fs.readFileSync(whitelistPath, 'utf8')) || []; } catch { whitelist = []; }
  const legacySnap = loadSnapshot(legacyPath);
  const nextSnap = loadSnapshot(nextPath);
  const result = compare(legacySnap, nextSnap, whitelist);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ ...result, legacy: legacyPath, next: nextPath, whitelist: whitelistPath }, null, 2));
  } else {
    console.log(`${result.ok ? '✔' : '✖'} 状态对拍 · tasks=${result.compared.tasks} messages=${result.compared.messages} · 差异=${result.problems.length} · 白名单=${whitelist.length}`);
    for (const p of result.problems) console.log(`  - [${p.kind}/${p.id}/${p.field}] ${p.detail}`);
  }
  process.exit(result.ok ? 0 : 1);
}
