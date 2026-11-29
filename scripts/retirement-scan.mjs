#!/usr/bin/env node
// M4 S1 · 退役清单冻结 + 引用图快照/死链检查。
// Alma original。
//
// 用法：
//   node scripts/retirement-scan.mjs --write        # 冻结退役清单 + 当前引用图（docs/retirement/m4-retirement.json）
//                                                   # 注意：已有清单里的「退役前 baseline 快照」原样保留（证据不可被现状覆盖）
//   node scripts/retirement-scan.mjs --check        # 校验：清单覆盖 / 无死链 / 运行路径已解线（exit 0 = 绿）
//   node scripts/retirement-scan.mjs --json         # 机器可读
//
// 判据（S1/S3）：
//   1. 每个退役目标要么在仓内（不靠「删文件」假装退役），要么显式标注 wave=deleted；
//   2. 全仓相对 import/export 无死链（引用图无断头）；
//   3. `wave=S3`（本阶移出运行路径）的目标，不得出现在 router.mjs 的**静态**引用里
//      ——只允许经 core/dispatch.mjs / 分支内动态 import 按需拉起（legacy 回退路径）；
//   4. 冻结清单的 targets（id/path/wave/status/deferred_reason）与脚本内声明逐条一致（防静默改口径）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..');
export const MANIFEST_PATH = path.join(ROOT, 'docs', 'retirement', 'm4-retirement.json');
export const MANIFEST_SCHEMA = 'm4-retirement-manifest/v1';
export const RUNTIME_ENTRYPOINTS = Object.freeze(['router.mjs']);

/**
 * 退役目标（本阶口径，冻结）。
 *   wave: 'S3'          = M4 移出运行路径（文件保留 + 单测保留；物理删除待 M5 基线重冻）
 *         'M5-deferred' = 本阶**不退役**，需先落 Alma 侧替代件；原因必须写清
 *   status: 'de-wired'（已移出运行路径）| 'in-runtime'（仍在运行路径）| 'deleted'
 *   deferral: 非删除态的必填块（M6 起强制）——延后必须写明「谁复核、什么决定、被什么挡住、双签有无」，
 *             杜绝「静默保留」；翻成 `deleted` 时 dual_sign 必须为 true（见 check()）。
 */
export const RETIREMENT_TARGETS = Object.freeze([
  {
    id: 'scheduler', path: 'core/scheduler.mjs', wave: 'S3', status: 'de-wired', retire_by: 'M5',
    reason: '派发判定迁 core/readiness.mjs + core/sched-native.mjs；旧件留作 ROUTER_SCHED=legacy 回退（物理删除需 M5 基线重冻）',
    deferral: {
      reviewed_at: 'M6', decision: 'deferred', dual_sign: false,
      blockers: ['G4 冻结基线含 scheduler 用例（删文件即删用例，须重冻 p2p=322 基线）', '重冻须 Planner + Evaluator 双签（spec §6.1），M6 未签']
    }
  },
  {
    id: 'main-agent-loop', path: 'core/main-agent-loop.mjs', wave: 'S3', status: 'de-wired', retire_by: 'M5',
    reason: '崩溃重放（recoverInterrupted）迁 core/recover.mjs；S-MAIN 循环改由 Alma 线程 + scheduling skill 承载',
    deferral: {
      reviewed_at: 'M6', decision: 'deferred', dual_sign: false,
      blockers: ['替代件已在位（core/recover.mjs），无功能阻断；仅剩「删测试 → 重冻基线」这一步', '重冻须 Planner + Evaluator 双签（spec §6.1），M6 未签']
    }
  },
  {
    id: 'rpc', path: 'core/rpc.mjs', wave: 'M5-deferred', status: 'in-runtime', retire_by: 'M5',
    deferred_reason: 'rpc 是**工具面传输**（board MCP 直连经 lib/board-server.mjs → /rpc），不是派发面。M4 退役它等于当场断掉全部工具调用，与「每步 fail=0 / 零触 prod」直接冲突；须先落 Alma 侧新传输再退',
    deferral: {
      reviewed_at: 'M6', decision: 'deferred', dual_sign: false,
      blockers: ['Alma 侧传输半成：ROUTER_MCP_DIRECT=1 直连形态已实作，但默认仍是 RPC，且 router /rpc 端点无替代', 'router.mjs 仍静态 import startRpcServer（退役即断工具面）', '删模块 + 删基线用例须双签重冻']
    }
  },
  ...[
    ['claude-main', 'lib/claude-main.mjs'],
    ['oneshot-main', 'lib/oneshot-main.mjs'],
    ['acp-main', 'lib/acp-main.mjs'],
    ['agy-main', 'lib/agy-main.mjs'],
    ['zcode-app-server', 'lib/zcode-app-server.mjs']
  ].map(([id, p]) => ({
    id, path: p, wave: 'M5-deferred', status: 'in-runtime', retire_by: 'M5',
    deferred_reason: '主代理会话宿主（*-main）。退役前提是 Alma 侧接管主代理会话（M5 窗口）；M4 内 router 仍是宿主，退役即无主代理会话',
    deferral: {
      reviewed_at: 'M6', decision: 'deferred', dual_sign: false,
      blockers: ['Alma 侧会话宿主不在本仓（无接管件），router.mjs 仍是唯一宿主', '删模块 = 主代理会话当场失去实现（与 fail=0 冲突）', '删基线用例须双签重冻']
    }
  }))
]);

// 扫描范围：第一方 Node 模块（.mjs/.js/.cjs）。dsh-web 等第三方 UI 资产包里
// 有「字符串内的 import 说明文字」（如 import('./views.ts') 写在 TS 源码字符串里），不是真引用，整目录不计入引用图。
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'logs', 'dist', 'desktop-app', 'recordings', 'site', 'dist-sea', '.venv', 'dsh-web']);
const EXTS = new Set(['.mjs', '.js', '.cjs']);

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(full, out); }
    else if (EXTS.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

export const rel = p => path.relative(ROOT, p).replace(/\\/g, '/');

/** 抽取一个文件的引用：static（import/export from）+ dynamic（import('…')）。 */
export function refsOf(text) {
  const staticRefs = [];
  const dynamicRefs = [];
  const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of cleaned.matchAll(/from\s+['"]([^'"]+)['"]/g)) staticRefs.push(m[1]);
  for (const m of cleaned.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) staticRefs.push(m[1]);
  for (const m of cleaned.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) dynamicRefs.push(m[1]);
  return { static: staticRefs, dynamic: dynamicRefs };
}

/** 相对说明符解析成仓内绝对路径（不做 node_modules 解析）。 */
export function resolveSpecifier(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const abs = path.resolve(path.dirname(fromFile), spec);
  const candidates = [abs, `${abs}.mjs`, `${abs}.js`, `${abs}.cjs`, path.join(abs, 'index.mjs'), path.join(abs, 'index.js')];
  for (const c of candidates) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return { missing: abs };
}

/** 全仓引用图：{ files, importers(targetPath) → { static:[], dynamic:[] }, deadLinks[] } */
export function scanGraph() {
  const files = walk(ROOT);
  const byTarget = new Map();
  const deadLinks = [];
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const refs = refsOf(text);
    for (const kind of ['static', 'dynamic']) {
      for (const spec of refs[kind]) {
        const resolved = resolveSpecifier(file, spec);
        if (!resolved) continue;
        if (resolved.missing) { deadLinks.push({ file: rel(file), spec, kind, resolved: rel(resolved.missing) }); continue; }
        const key = rel(resolved);
        const bucket = byTarget.get(key) || { static: [], dynamic: [] };
        bucket[kind].push(rel(file));
        byTarget.set(key, bucket);
      }
    }
  }
  return { files: files.map(rel), byTarget, deadLinks };
}

/** 运行路径解线检查：wave=S3 的目标不得在入口文件的静态引用里。 */
export function runtimeWiringProblems(graph = scanGraph(), targets = RETIREMENT_TARGETS, entrypoints = RUNTIME_ENTRYPOINTS) {
  const problems = [];
  for (const target of targets) {
    if (target.wave !== 'S3') continue;
    const importers = graph.byTarget.get(target.path) || { static: [], dynamic: [] };
    for (const entry of entrypoints) {
      if (importers.static.includes(entry)) problems.push({ kind: 'still-statically-imported', target: target.id, entry });
    }
  }
  return problems;
}

/**
 * 冻结时刻（HEAD 版本）的入口引用快照——S1 的「引用图落档」证据：
 * 退役前 router.mjs 静态引用了谁，退役后（`importers`）只剩谁。
 */
export function baselineEntrypointRefs(head = null) {
  const out = {};
  for (const entry of RUNTIME_ENTRYPOINTS) {
    try {
      const text = execFileSync('git', ['show', head ? `${head}:${entry}` : `HEAD:${entry}`], { cwd: ROOT, encoding: 'utf8' });
      const refs = refsOf(text);
      out[entry] = {
        static: refs.static.filter(s => s.startsWith('.')).map(s => path.posix.normalize(path.posix.join(path.posix.dirname(entry), s))),
        dynamic: refs.dynamic.filter(s => s.startsWith('.')).map(s => path.posix.normalize(path.posix.join(path.posix.dirname(entry), s)))
      };
    } catch { out[entry] = null; }
  }
  return out;
}

/**
 * 生成清单。
 * `baseline` 是「**退役前**入口引用快照」——它是证据，只能取一次：已有清单里的 baseline **默认原样保留**，
 * 绝不用「当前 HEAD」重算（否则解线后重跑 --write 会把证据覆盖成现状，M6 首跑即踩过此坑）。
 * 需要重取时显式传 `{ preserveBaseline: false }`，且必须先落账说明为什么。
 */
export function buildManifest(graph = scanGraph(), { preserveBaseline = true } = {}) {
  let head = null;
  try { head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { head = null; }
  let prior = null;
  try { prior = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch { prior = null; }
  const keepPriorBaseline = preserveBaseline && prior?.baseline && Object.keys(prior.baseline).length > 0;
  const baseline = keepPriorBaseline ? prior.baseline : baselineEntrypointRefs(head);
  const baselineHead = keepPriorBaseline ? (prior.baseline_head ?? prior.head ?? null) : head;
  return {
    schema: MANIFEST_SCHEMA,
    frozenAt: new Date().toISOString().slice(0, 10),
    head,
    baseline_head: baselineHead,
    baseline,
    entrypoints: [...RUNTIME_ENTRYPOINTS],
    switch: {
      sched: { env: 'ROUTER_SCHED', values: ['alma', 'legacy'], default: 'alma', hint: 'legacy = 回旧 core/scheduler.mjs' },
      governance: { env: 'ROUTER_GOVERNANCE_MODE', values: ['monitor', 'enforce'], default: 'monitor' },
      governanceOff: { env: 'ROUTER_GOVERNANCE', values: ['off'], default: '(unset)' }
    },
    targets: RETIREMENT_TARGETS.map(t => ({
      id: t.id, path: t.path, wave: t.wave, status: t.status, retire_by: t.retire_by,
      ...(t.reason ? { reason: t.reason } : {}),
      ...(t.deferred_reason ? { deferred_reason: t.deferred_reason } : {}),
      ...(t.deferral ? { deferral: t.deferral } : {}),
      present: fs.existsSync(path.join(ROOT, t.path)),
      importers: graph.byTarget.get(t.path) || { static: [], dynamic: [] }
    }))
  };
}

export function check() {
  const problems = [];
  const graph = scanGraph();
  for (const t of RETIREMENT_TARGETS) {
    const exists = fs.existsSync(path.join(ROOT, t.path));
    if (!exists && t.wave !== 'deleted') problems.push({ kind: 'missing-target', target: t.id, path: t.path, detail: '退役目标不在仓内（不允许用删文件假装退役）' });
    if (t.wave === 'M5-deferred' && !t.deferred_reason) problems.push({ kind: 'missing-reason', target: t.id, detail: 'M5-deferred 必须写明延后原因' });
    // M6 起：非删除态必须带 deferral 块（不许「静默保留」）。
    if (t.status !== 'deleted') {
      const d = t.deferral;
      if (!d) problems.push({ kind: 'missing-deferral', target: t.id, detail: '非删除态必须登记 deferral（reviewed_at/decision/blockers/dual_sign），不许静默保留' });
      else {
        if (!d.reviewed_at || !d.decision) problems.push({ kind: 'missing-deferral', target: t.id, detail: 'deferral 必须写明 reviewed_at 与 decision' });
        if (!Array.isArray(d.blockers) || d.blockers.length === 0) problems.push({ kind: 'missing-deferral', target: t.id, detail: 'deferral.blockers 不得为空（延后必须写清被什么挡住）' });
      }
    }
    // 反作弊：翻成删除态必须先有双签，否则门红。
    if (t.status === 'deleted' && t.deferral?.dual_sign !== true) {
      problems.push({ kind: 'unsigned-delete', target: t.id, detail: '删除态需 deferral.dual_sign=true（spec §6.1 基线重冻双签），无签名不得翻删除态' });
    }
  }
  for (const d of graph.deadLinks) problems.push({ kind: 'dead-link', ...d });
  problems.push(...runtimeWiringProblems(graph).map(p => ({ ...p, detail: `${p.entry} 仍静态引用 wave=S3 目标（应经 core/dispatch.mjs 动态拉起）` })));
  let frozen = null;
  try { frozen = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch { problems.push({ kind: 'manifest', detail: `退役清单缺失或不可解析：${rel(MANIFEST_PATH)}` }); }
  if (frozen) {
    if (frozen.schema !== MANIFEST_SCHEMA) problems.push({ kind: 'manifest', detail: `schema 不符（${frozen.schema}）` });
    const frozenTargets = frozen.targets || [];
    const declared = RETIREMENT_TARGETS.map(t => `${t.id}|${t.path}|${t.wave}|${t.status}`);
    const onDisk = frozenTargets.map(t => `${t.id}|${t.path}|${t.wave}|${t.status}`);
    if (JSON.stringify(declared.slice().sort()) !== JSON.stringify(onDisk.slice().sort())) {
      problems.push({ kind: 'manifest', detail: '冻结清单与脚本声明不一致（口径漂移；改动须先 --write 并落账）' });
    }
  }
  return { ok: problems.length === 0, problems, targets: RETIREMENT_TARGETS.length, deadLinks: graph.deadLinks.length, files: graph.files.length };
}

function write() {
  const manifest = buildManifest();
  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    written: rel(MANIFEST_PATH), targets: manifest.targets.length, head: manifest.head,
    baseline_head: manifest.baseline_head,
    baseline_preserved: manifest.baseline_head !== manifest.head,
    de_wired: manifest.targets.filter(t => t.status === 'de-wired').map(t => t.id),
    deferred: manifest.targets.filter(t => t.wave === 'M5-deferred').map(t => t.id),
    deferrals: manifest.targets.filter(t => t.deferral).map(t => `${t.id}:${t.deferral.decision}${t.deferral.dual_sign ? '(dual_sign)' : ''}`)
  }));
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  if (argv.includes('--write')) write();
  else if (argv.includes('--check')) {
    const res = check();
    if (argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else if (res.ok) console.log(`✔ 退役清单门 · targets=${res.targets} · 文件=${res.files} · 死链=${res.deadLinks} · manifest=${rel(MANIFEST_PATH)}`);
    else {
      console.error('✖ 退役清单门失败：');
      for (const p of res.problems) console.error(`  - [${p.kind}] ${p.target || p.file || ''} ${p.detail || `${p.spec} → ${p.resolved}`}`);
    }
    process.exit(res.ok ? 0 : 1);
  } else {
    console.error('usage: node scripts/retirement-scan.mjs --write | --check [--json]');
    process.exit(2);
  }
}
