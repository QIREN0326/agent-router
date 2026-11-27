#!/usr/bin/env node
// SWE-bench 式硬判定验收门（T0）
// 判定口径：只有「全量 fail=0 且 P2P 全 pass 且 F2P 全 pass」才算 PASS；
// 不存在「基本通过」「大部分通过」。任一偏离 → exit 1。
//
// 用法：
//   冻结基线  node scripts/acceptance-gate.mjs --freeze <report.txt> --out scripts/acceptance-baseline.json [--f2p "name1|name2"]
//   执行判定  node scripts/acceptance-gate.mjs --report <report.txt> --baseline scripts/acceptance-baseline.json
//
// report.txt = `node --test` 的默认 spec reporter 输出（TAP 风格 ok/not ok + # 汇总）。
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

function parseReport(file) {
  const buf = fs.readFileSync(file);
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.toString('utf16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = buf.subarray(2).swap16?.().toString('utf16le') ?? buf.toString('ucs2');
  else { text = buf.toString('utf8'); if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); }
  const tests = new Map();
  const summary = { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 };
  for (const line of text.split(/\r?\n/)) {
    let m = line.match(/^(not ok|ok)\s+\d+\s+-\s+(.*)$/);
    if (m) {
      const ok = m[1] === 'ok';
      let name = m[2];
      let skipped = false;
      if (/\s+#\s*SKIP\b/i.test(name)) { skipped = true; name = name.replace(/\s+#\s*SKIP\b.*$/i, ''); }
      tests.set(name.trim(), skipped ? 'skip' : (ok ? 'pass' : 'fail'));
      continue;
    }
    m = line.match(/^#\s+(tests|pass|fail|skipped|cancelled|todo)\s+(\d+)\s*$/);
    if (m) summary[m[1]] = Number(m[2]);
  }
  return { tests, summary };
}

const freeze = opt('freeze');
if (freeze) {
  const { tests, summary } = parseReport(freeze);
  if (summary.fail !== 0) { console.error(`FREEZE_REFUSED: report has fail=${summary.fail}; a baseline must be green`); process.exit(2); }
  let f2p = (opt('f2p') || '').split('|').map(s => s.trim()).filter(Boolean);
  const f2pFile = opt('f2p-file');
  if (f2pFile) f2p.push(...fs.readFileSync(f2pFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean));
  const contains = (opt('f2p-contains') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (contains.length) {
    for (const sub of contains) {
      const hit = [...tests.keys()].filter(n => n.includes(sub));
      if (hit.length !== 1) { console.error(`FREEZE_REFUSED: --f2p-contains "${sub}" matched ${hit.length} tests`); process.exit(2); }
      f2p.push(hit[0]);
    }
  }
  f2p = [...new Set(f2p)];
  for (const n of f2p) if (!tests.has(n)) { console.error(`FREEZE_REFUSED: F2P not found in report: ${n}`); process.exit(2); }
  const p2p = [...tests.entries()].filter(([n, s]) => s === 'pass' && !f2p.includes(n)).map(([n]) => n);
  const skipped = [...tests.entries()].filter(([, s]) => s === 'skip').map(([n]) => n);
  const manifest = { schema: 'acceptance-gate/v1', frozenAt: new Date().toISOString(), source: path.basename(freeze), summary, f2p, p2p, skipped };
  const out = opt('out', 'scripts/acceptance-baseline.json');
  fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ frozen: out, p2p: p2p.length, f2p: f2p.length, skipped: skipped.length, tests: summary.tests }));
  process.exit(0);
}

const report = opt('report');
const baseline = opt('baseline');
if (!report || !baseline) { console.error('usage: --report <report.txt> --baseline <manifest.json>  |  --freeze <report.txt> --out <manifest.json> --f2p "a|b"'); process.exit(2); }
const man = JSON.parse(fs.readFileSync(baseline, 'utf8'));
const cand = parseReport(report);
const problems = [];
if (cand.summary.fail !== 0) problems.push(`total fail=${cand.summary.fail} (must be 0)`);
for (const [n, st] of cand.tests) if (st === 'fail') problems.push(`FAIL: ${n}`);
for (const n of man.f2p) {
  const st = cand.tests.get(n);
  if (st === undefined) problems.push(`F2P missing: ${n}`);
  else if (st !== 'pass') problems.push(`F2P not pass (${st}): ${n}`);
}
for (const n of man.p2p) {
  const st = cand.tests.get(n);
  if (st === undefined) problems.push(`P2P missing: ${n}`);
  else if (st !== 'pass') problems.push(`P2P not pass (${st}): ${n}`);
}
const verdict = problems.length === 0 ? 'PASS' : 'FAIL';
console.log(JSON.stringify({ verdict, total: cand.summary.tests, pass: cand.summary.pass, fail: cand.summary.fail, skipped: cand.summary.skipped, p2p: man.p2p.length, f2p: man.f2p.length, problems }, null, 2));
process.exit(verdict === 'PASS' ? 0 : 1);
