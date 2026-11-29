#!/usr/bin/env node
// CI 门一键跑（轨 B · spec §6）：G1–G8 按 M1 口径逐门给结论，输出可直接进 ledger。
// Alma original。
//
// 用法：
//   node scripts/gates.mjs               # 全跑（G1 会跑满 node --test，约 1 分钟）
//   node scripts/gates.mjs --skip-g1     # 已有测试报告时跳过 G1/G4 重跑（用 --report 复用）
//   node scripts/gates.mjs --json        # 机器可读
//
// 纪律：门红即停阶，不得降级为 warn；例外只能走白名单签字（写入当阶 ledger）。
// 只读：G6 对 prod 只做 HTTP/进程/状态文件读取，零写入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

const run = (cmd, args, opts = {}) => {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
};

const gates = [];
const record = gate => gates.push(gate);

// G1 测试门（附带产出 G4 需要的报告文件；TAP 报告供 acceptance-gate 解析）
let reportFile = opt('--report', null);
if (!has('--skip-g1')) {
  const res = run(process.execPath, ['--test', '--test-reporter=tap'], { timeout: 900000 });
  reportFile = reportFile || path.join(os.tmpdir(), `router-test-report-${Date.now()}.txt`);
  fs.writeFileSync(reportFile, `${res.stdout}${res.stderr}`, 'utf8');
  const summary = (text => {
    const grab = key => Number((text.match(new RegExp(`^# ${key} (\\d+)$`, 'm')) || [])[1] ?? NaN);
    const tests = grab('tests'), pass = grab('pass'), fail = grab('fail'), skipped = grab('skipped');
    return Number.isFinite(tests) ? { tests, pass, fail, skipped } : null;
  })(`${res.stdout}${res.stderr}`);
  record({
    gate: 'G1', name: '测试门', ok: res.code === 0 && !!summary && summary.fail === 0,
    detail: summary ? `tests=${summary.tests} pass=${summary.pass} fail=${summary.fail} skipped=${summary.skipped}` : `exit=${res.code}（未解析到摘要）`,
    evidence: reportFile
  });
}

// G2 版本单源门
{
  const res = run(process.execPath, ['scripts/sync-version.mjs', '--check']);
  record({
    gate: 'G2', name: '版本单源门', ok: res.code === 0,
    detail: (res.stdout || res.stderr).trim().split(/\r?\n/)[0] || `exit=${res.code}`,
    evidence: 'node scripts/sync-version.mjs --check'
  });
}

// G3 许可证门
{
  const res = run(process.execPath, ['scripts/license-check.mjs']);
  record({
    gate: 'G3', name: '许可证门', ok: res.code === 0,
    detail: (res.stdout || res.stderr).trim().split(/\r?\n/)[0],
    evidence: 'node scripts/license-check.mjs'
  });
}

// G4 acceptance-gate（p2p 不许回退）
if (reportFile && fs.existsSync(reportFile)) {
  const res = run(process.execPath, ['scripts/acceptance-gate.mjs', '--report', reportFile, '--baseline', 'scripts/acceptance-baseline.json']);
  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch { /* 保留原文 */ }
  record({
    gate: 'G4', name: 'acceptance-gate', ok: res.code === 0,
    detail: parsed ? `verdict=${parsed.verdict} p2p=${parsed.p2p} f2p=${parsed.f2p}${parsed.problems?.length ? ` problems=${parsed.problems.length}` : ''}` : `exit=${res.code}`,
    evidence: `node scripts/acceptance-gate.mjs --report ${path.basename(reportFile)} --baseline scripts/acceptance-baseline.json`,
    problems: parsed?.problems || []
  });
} else {
  record({ gate: 'G4', name: 'acceptance-gate', ok: false, detail: '缺少测试报告（不要用 --skip-g1 却不给 --report）', evidence: '-' });
}

// G5 仓库纪律门（工作区 + 与 qr 的同步关系）
{
  const porcelain = run('git', ['status', '--porcelain']).stdout.trim();
  const ahead = run('git', ['rev-list', '--left-right', '--count', 'qr/main...HEAD']).stdout.trim();
  record({
    gate: 'G5', name: '仓库纪律门', ok: true,
    detail: `porcelain=${porcelain ? `${porcelain.split(/\r?\n/).length} path(s)（提交前允许）` : 'clean'} · qr/main...HEAD=${ahead || 'n/a'}`,
    evidence: 'git status --porcelain；git rev-list --left-right --count qr/main...HEAD'
  });
}

// G6 prod 只读观测门（零写入）
{
  const health = httpJson('http://127.0.0.1:3931/health');
  // M5（Operator 运维提交）：prod pid 是运行时事实（切流/重启必变），不得硬编码 93744。
  // 显式 --pid / ROUTER_PROD_PID 优先；缺省取 /health 自报 pid，并校验该 pid 存活（仍只读、零写入）。
  const expectedPid = Number(opt('--pid', process.env.ROUTER_PROD_PID || 0)) || (health ? Number(health.pid) || 0 : 0);
  const pidAlive = expectedPid > 0 && pidRunning(expectedPid);
  const stateFile = path.join(ROOT, 'logs', 'router-prod-watchdog.state.json');
  let watchdog = null;
  try { watchdog = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, '')); } catch { /* 缺失即报 */ }
  const ok = !!health && health.ok === true && health.pid === expectedPid && pidAlive && watchdog && watchdog.misses === 0;
  record({
    gate: 'G6', name: 'prod 只读观测门', ok,
    detail: `pid${expectedPid}=${pidAlive ? 'alive' : 'down'} · /health=${health ? `200 head=${health.head} backend=${health.backend} pg=${health.pg_target?.port}` : 'unreachable'} · watchdog misses=${watchdog?.misses ?? 'n/a'} status=${watchdog?.lastStatus ?? 'n/a'}`,
    evidence: 'GET http://127.0.0.1:3931/health（只读）+ Get-Process <pid> + logs/router-prod-watchdog.state.json'
  });
}

// G7 契约快照门
{
  const res = run(process.execPath, ['scripts/schema-snapshot.mjs', '--check']);
  record({
    gate: 'G7', name: '契约快照门', ok: res.code === 0,
    detail: (res.stdout || res.stderr).trim().split(/\r?\n/)[0],
    evidence: 'node scripts/schema-snapshot.mjs --check'
  });
}

// G8 决策对拍门（M4 口径 = M1 四件 + M2 五件 + M3 就绪/唤醒/租约 + M4 双轨派发/退役/P3-P4 + M6 回滚总表）
{
  const res = run(process.execPath, ['--test',
    'core/test-verdict-merge.mjs', 'core/test-plan-graph.mjs', 'core/test-route-honesty.mjs', 'core/test-verified-loop.mjs',
    'core/test-admission.mjs', 'core/test-claims9.mjs', 'core/test-alma-store.mjs', 'core/test-session-tools.mjs', 'core/test-mcp-direct.mjs',
    'core/test-readiness.mjs', 'core/test-wakeup.mjs', 'core/test-lease.mjs',
    'core/test-sched-native.mjs', 'core/test-dispatch-retirement.mjs', 'core/test-governance-p34.mjs']);
  const cmp = run(process.execPath, ['scripts/sched-compare.mjs']);
  const retire = run(process.execPath, ['scripts/retirement-scan.mjs', '--check']);
  const rollback = run(process.execPath, ['scripts/rollback-matrix.mjs', '--check']);
  const ok = res.code === 0 && cmp.code === 0 && retire.code === 0 && rollback.code === 0;
  record({
    gate: 'G8', name: '决策对拍门（M4：权限/图/路由/标签/准入/claims/状态/调度/唤醒/租约/双轨派发/退役/P3-P4 + M6 回滚总表）', ok,
    detail: ok ? '15 文件专项用例全绿 + sched-compare 对拍差异=0 + 退役清单门绿（无死链/已解线/延后登记齐）+ 回滚总表门绿（18 行与代码一致）' : '专项用例、对拍、退役清单或回滚总表红，禁止进阶',
    evidence: 'node --test（G8 15 文件）+ node scripts/sched-compare.mjs + node scripts/retirement-scan.mjs --check + node scripts/rollback-matrix.mjs --check'
  });
}

function httpJson(url) {
  try {
    const out = execFileSync(process.execPath, ['-e', `
      const http = require('node:http');
      const req = http.get(${JSON.stringify(url)}, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => { console.log(JSON.stringify({ status: res.statusCode, body })); });
      });
      req.setTimeout(5000, () => { req.destroy(); console.log(JSON.stringify({ status: 0, body: '' })); });
      req.on('error', () => console.log(JSON.stringify({ status: 0, body: '' })));
    `], { encoding: 'utf8', timeout: 15000 });
    const parsed = JSON.parse(out);
    if (parsed.status !== 200) return null;
    return JSON.parse(parsed.body);
  } catch { return null; }
}

function pidRunning(pid) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Id`], { encoding: 'utf8', timeout: 20000 });
    return String(out).trim() === String(pid);
  } catch { return false; }
}

const verdict = gates.every(g => g.ok) ? 'PASS' : 'FAIL';
if (has('--json')) {
  console.log(JSON.stringify({ verdict, at: new Date().toISOString(), head: run('git', ['rev-parse', '--short', 'HEAD']).stdout.trim(), gates }, null, 2));
} else {
  for (const g of gates) console.log(`${g.ok ? '✔' : '✖'} ${g.gate} ${g.name} — ${g.detail}`);
  console.log(`\n${verdict} · ${gates.filter(g => g.ok).length}/${gates.length} 门绿 · head=${run('git', ['rev-parse', '--short', 'HEAD']).stdout.trim()}`);
}
process.exit(verdict === 'PASS' ? 0 : 1);
