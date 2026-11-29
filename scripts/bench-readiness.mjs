#!/usr/bin/env node
// readiness 判定热路径基准（before/after 对拍用）。
// Alma original。
//
// 用法：node scripts/bench-readiness.mjs [--repeats 7] [--json]
//
// 测量纪律（踩坑后定稿）：**每个指标在独立子进程里测**。
// 同进程连续测多个指标会互相污染（JIT 状态 / GC / 内存布局），实测同一条命令下
// 同一指标在同进程内的波动可达 2 倍（148ms ↔ 314ms），跨指标污染更甚。
// 故本脚本按 (指标 × N) 逐个 fork 子进程测，只取各子进程内的中位数。
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const REPEATS = Math.max(1, Number(opt('repeats', 7)) || 7);
const SIZES = [240, 480, 960, 1920];
const METRICS = ['evaluateReadiness', 'simulateKick', 'judgeTaskAll'];

/** 单指标单 N 的子进程测量脚本（自包含，避免外部干扰）。 */
const worker = (metric, N, repeats) => `
const { evaluateReadiness, judgeTask, simulateKick } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'core', 'readiness.mjs')).href)});
const roster = ['dev','qa','ops','rev'];
const limits = { dev: 3, qa: 2, ops: 4, rev: 2 };
const tasks = [];
for (let i = 1; i <= ${N}; i++) {
  tasks.push({ id: 'T'+i, title: 'r-'+i, spec: 's', assignee: roster[i % roster.length], status: 'pending',
    blocked_by: (i > 1 && i % 3 !== 0) ? ['T'+(i-1)] : [] });
}
const world = { tasks, roster, limits, activeTaskIds: [], activeByAgent: {} };
const t = fn => { const t0 = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t0) / 1e6; };
const run = ${JSON.stringify(metric)} === 'evaluateReadiness' ? () => evaluateReadiness(world)
  : ${JSON.stringify(metric)} === 'simulateKick' ? () => simulateKick(world)
  : () => { for (const tk of tasks) judgeTask(tk, world); };
for (let i = 0; i < 3; i++) run();                       // 预热
const out = [];
for (let r = 0; r < ${repeats}; r++) out.push(t(run));
out.sort((a,b) => a-b);
console.log(JSON.stringify({ median: out[Math.floor(out.length/2)], min: out[0], max: out[out.length-1] }));
`;

const rows = [];
for (const N of SIZES) {
  const row = { N };
  for (const metric of METRICS) {
    let parsed = null;
    try {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', worker(metric, N, REPEATS)], { encoding: 'utf8' });
      parsed = JSON.parse(out.trim().split('\n').pop());
    } catch (e) { parsed = { median: null, min: null, max: null, error: e?.message }; }
    row[metric] = {
      medianMs: parsed.median == null ? null : +parsed.median.toFixed(2),
      minMs: parsed.min == null ? null : +parsed.min.toFixed(2),
      maxMs: parsed.max == null ? null : +parsed.max.toFixed(2)
    };
  }
  rows.push(row);
}

if (argv.includes('--json')) console.log(JSON.stringify({ repeats: REPEATS, isolation: '每指标独立子进程', rows }, null, 2));
else {
  console.log(`repeats=${REPEATS} · 隔离=每指标独立子进程`);
  console.log('N\tevaluateReadiness(ms)\tsimulateKick(ms)\tjudgeTask×N(ms)');
  for (const r of rows) {
    console.log(`${r.N}\t${r.evaluateReadiness.medianMs}\t\t\t${r.simulateKick.medianMs}\t\t${r.judgeTaskAll.medianMs}`);
  }
}
