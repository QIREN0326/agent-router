#!/usr/bin/env node
// OWNER: FACTORY
// M4 S7b · 回滚演练（三条回滚路径 + stable-link 回切 dry-run），全程只读 prod。
//
// 用法：node scripts/s7b_rollback_drill.mjs [--out work/m4-s7b-rollback-drill.json]
//
// 演练三条路径（plan §4 S7b）：
//   ① exe 回切：旧 exe 留档完整（sha 对得上）+ stable link 回切**演练**（在临时沙箱里
//      重定向 link，绝不改 dist 里的真链；dist 只读）。
//   ② ROUTER_SCHED=legacy：真子进程 + env 起派发闸，必须回旧 core/scheduler.mjs；
//      ROUTER_SCHED=alma（默认）必须走 core/sched-native.mjs。
//   ③ ROUTER_GOVERNANCE=off（= legacy，P3/P4 不挂载）/ ROUTER_GOVERNANCE_MODE=monitor
//      （只记不拦）/ enforce（耗尽硬停）三档在真子进程里各跑一次超预算调用。
//
// 红线：不写 dist（除临时沙箱）、不读线上 router-config.json、不连 PG、不碰 3931/pid93744。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const sha16 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);
const exists = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const posix = p => String(p).split(String.fromCharCode(92)).join('/');
const dist = p => path.join(ROOT, 'dist', p);

/** 干净子进程 env：剥掉线上 PG 指向与 head/档位覆盖，避免误连 prod。 */
function cleanEnv() {
  const env = { ...process.env };
  for (const k of ['ROUTER_PG_URL', 'DATABASE_URL', 'PGHOST', 'PGPORT', 'ROUTER_PG_HOST',
    'ROUTER_PG_PORT', 'ROUTER_EXE_HEAD', 'ROUTER_VERSION_FILE', 'ROUTER_SCHED',
    'ROUTER_GOVERNANCE', 'ROUTER_GOVERNANCE_MODE']) delete env[k];
  return env;
}

function runChild(code, extraEnv = {}) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...cleanEnv(), ...extraEnv }
  });
  const text = (res.stdout || '').trim();
  let json = null;
  try { json = JSON.parse(text.split(String.fromCharCode(10)).pop()); } catch { /* 保留原文 */ }
  return { exit: res.status, json, stdout: res.stdout || '', stderr: (res.stderr || '').trim().split(String.fromCharCode(10)).slice(-3).join(' | ') };
}

const NL = String.fromCharCode(10);
const rootUrl = pathToUrl(ROOT);
function pathToUrl(p) { return 'file:///' + posix(p).replace(/^\//, ''); }

/** 路径①：旧 exe 留档完整 + stable link 回切 dry-run（沙箱内重定向，dist 只读）。 */
function drillExe() {
  const legacy = dist('router.exe');
  const current = dist('router-l20.exe');
  const stable = dist('router-prod.exe');
  const fresh = dist('router-m4.exe');
  const shas = {
    legacy: exists(legacy) ? sha16(legacy) : null,
    current: exists(current) ? sha16(current) : null,
    stable: exists(stable) ? sha16(stable) : null,
    fresh: exists(fresh) ? sha16(fresh) : null
  };
  const rollbackTargetIntact = !!shas.legacy && !!shas.current && shas.current === shas.stable;

  // dry-run：在临时沙箱复刻 New-RouterProdSymlink.ps1 的「建链 → 重定向」两步，
  // 用 dist 里的真 exe 作为链接目标（只读引用），验证回切机制可用而不动 dist。
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 's7b-link-'));
  const link = path.join(sandbox, 'router-prod.exe');
  const steps = [];
  let tier = 'none';
  const mk = (target) => {
    try { fs.symlinkSync(target, link, 'file'); return 'symlink'; } catch { /* 需权限 */ }
    try { fs.linkSync(target, link); return 'hardlink'; } catch { /* 跨卷/权限 */ }
    fs.copyFileSync(target, link); return 'copy';
  };
  try {
    tier = mk(current);
    const first = tier === 'symlink' ? fs.readlinkSync(link) : sha16(link);
    steps.push({ step: 'link->current', tier, resolved: tier === 'symlink' ? posix(first) : `sha16=${first}` });
    fs.rmSync(link, { force: true });
    const tier2 = mk(legacy);
    const second = tier2 === 'symlink' ? fs.readlinkSync(link) : sha16(link);
    steps.push({
      step: 'retarget->legacy', tier: tier2,
      resolved: tier2 === 'symlink' ? posix(second) : `sha16=${second}`,
      matchesLegacy: tier2 === 'symlink' ? sha16(second) === shas.legacy : second === shas.legacy
    });
  } finally {
    try { fs.rmSync(link, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const dryRunOk = steps.length === 2 && steps[1].matchesLegacy === true;

  return {
    ok: rollbackTargetIntact && dryRunOk,
    distShas: shas,
    rollbackTargetIntact,
    stableLinkSameAsCurrent: shas.stable === shas.current,
    dryRun: { sandbox: 'os.tmpdir（已清理）', steps, verdict: dryRunOk ? 'PASS' : 'FAIL' },
    rollbackCommands: [
      'node scripts/New-RouterProdSymlink.ps1 -Target router-l20.exe   # stable link 回切当前 prod exe',
      'node scripts/New-RouterProdSymlink.ps1 -Target router.exe       # 再退一档：legacy 旧 exe'
    ]
  };
}

/** 路径②：ROUTER_SCHED 双轨（真子进程 + env）。 */
function drillSched() {
  const code = [
    `const m = await import('${rootUrl}/core/dispatch.mjs');`,
    `const board = { on(){}, off(){}, once(){}, emit(){}, tasks: [], getTask(){ return null; }, updateTask(){} };`,
    `const g = await m.createScheduler({ board, agents: ['probe'], concurrency: {}, run: async () => ({}) });`,
    `console.log(JSON.stringify({ env: process.env.ROUTER_SCHED ?? null, mode: g.mode, cls: g.scheduler?.constructor?.name ?? null, hint: m.schedSwitchHint(g.mode) }));`
  ].join(NL);
  const alma = runChild(code, { ROUTER_SCHED: 'alma' });
  const legacy = runChild(code, { ROUTER_SCHED: 'legacy' });
  const ok = alma.json?.mode === 'alma' && alma.json?.cls === 'AlmaScheduler'
    && legacy.json?.mode === 'legacy' && legacy.json?.cls === 'Scheduler';
  return {
    ok,
    alma: alma.json || { error: alma.stderr },
    legacy: legacy.json || { error: legacy.stderr },
    rollbackCommands: ['ROUTER_SCHED=legacy node router.mjs …   # 一键回旧 Scheduler', 'ROUTER_SCHED=alma node router.mjs …   # 切回原生派发']
  };
}

/** 路径③：ROUTER_GOVERNANCE=off / ROUTER_GOVERNANCE_MODE=monitor|enforce（真子进程 + env）。 */
function drillGovernance() {
  const code = [
    `const m = await import('${rootUrl}/core/governance.mjs');`,
    `const off = String(process.env.ROUTER_GOVERNANCE || '').trim().toLowerCase() === 'off';`,
    `const mode = m.governanceMode(process.env);`,
    `const out = { governance: process.env.ROUTER_GOVERNANCE ?? null, mode, mounted: !off };`,
    `if (!off) {`,
    `  const gw = new m.ToolGateway({ mode, logger: () => {} });`,
    `  gw.openRun({ runId: 's7b-probe', budget: 1 });`,
    `  const tok = gw.approvals.issue({ tool: 'create_task', runId: 's7b-probe', by: 's7b-drill' }).token;`,
    `  const v = gw.authorize({ runId: 's7b-probe', tool: 'create_task', approvalToken: tok });`,
    `  const run = gw.budgets.get('s7b-probe');`,
    `  out.allow = v.allow; out.decision = v.decision; out.runState = run.state; out.spent = run.spent;`,
    `}`,
    `console.log(JSON.stringify(out));`
  ].join(NL);
  const off = runChild(code, { ROUTER_GOVERNANCE: 'off' });
  const monitor = runChild(code, { ROUTER_GOVERNANCE_MODE: 'monitor' });
  const enforce = runChild(code, { ROUTER_GOVERNANCE_MODE: 'enforce' });
  const ok = off.json?.mounted === false
    && monitor.json?.mounted === true && monitor.json?.mode === 'monitor'
    && monitor.json?.allow === true && monitor.json?.runState === 'RUNNING'
    && enforce.json?.mounted === true && enforce.json?.mode === 'enforce'
    && enforce.json?.allow === false && enforce.json?.runState === 'HALTED';
  return {
    ok,
    off: off.json || { error: off.stderr },
    monitor: monitor.json || { error: monitor.stderr },
    enforce: enforce.json || { error: enforce.stderr },
    rollbackCommands: [
      'ROUTER_GOVERNANCE=off node router.mjs …              # 完全不挂 P3/P4（legacy 行为）',
      'ROUTER_GOVERNANCE_MODE=monitor node router.mjs …     # 只记不拦（默认档）',
      'ROUTER_GOVERNANCE_MODE=enforce node router.mjs …     # 预算耗尽硬停（现档）'
    ]
  };
}

function main() {
  const exe = drillExe();
  const sched = drillSched();
  const governance = drillGovernance();
  const paths = { exe_switch_back: exe, sched_dual_track: sched, governance_dual_track: governance };
  const verdict = exe.ok && sched.ok && governance.ok ? 'PASS' : 'FAIL';
  const outPath = path.resolve(ROOT, opt('--out', 'work/m4-s7b-rollback-drill.json'));
  const evidence = {
    schema: 's7b-rollback-drill/v1',
    at: new Date().toISOString(),
    prodTouched: false,
    note: 'prod 只读：本演练不动 dist 既有 exe / 不连 PG / 不碰 3931 与 pid93744；链接回切仅在 os.tmpdir 沙箱内演练',
    paths,
    verdict
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + NL, 'utf8');
  console.log(JSON.stringify({
    verdict,
    exe_switch_back: { ok: exe.ok, stableEqualsCurrent: exe.stableLinkSameAsCurrent, dryRun: exe.dryRun.verdict, shas: exe.distShas },
    sched_dual_track: { ok: sched.ok, alma: sched.alma, legacy: sched.legacy },
    governance_dual_track: { ok: governance.ok, off: governance.off, monitor: governance.monitor, enforce: governance.enforce },
    evidence: posix(path.relative(ROOT, outPath))
  }, null, 2));
  process.exit(verdict === 'PASS' ? 0 : 1);
}

main();
