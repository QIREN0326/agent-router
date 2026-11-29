#!/usr/bin/env node
// G3 许可证门（轨 A）：NOTICE 主账 + 文件头出处 + ruvocal 零引用 + 三家上游仓只读。
// Alma original。
//
// 用法：node scripts/license-check.mjs [--json]
// 判据（spec §7.4）：
//   1. NOTICE.md 在仓根（勿双源），15 个机制点各有一条条目（C1..C5 / P1..P5 / R1..R5）
//   2. 仓内带 `Derived from` 头的文件，必须能在 NOTICE 里找到（源码与账本双向对齐）
//   3. 集成产物里 `ruvocal` 引用 = 0
//   4. 三家上游仓（CrewVela / Paperclip / Ruflo）存在时 `git status --porcelain` 必须为空
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..');
export const NOTICE_PATH = path.join(ROOT, 'NOTICE.md');

export const MECHANISM_POINTS = Object.freeze(['C1', 'C2', 'C3', 'C4', 'C5', 'P1', 'P2', 'P3', 'P4', 'P5', 'R1', 'R2', 'R3', 'R4', 'R5']);

/** 上游仓只读 pin（§0.2）。缺失 = 跳过（不算红，但不许谎报为「已核」）。 */
export const UPSTREAM_REPOS = Object.freeze([
  { name: 'crewvela', path: 'D:/HermesData/external/crewvela', pin: '51525c6' },
  { name: 'paperclip', path: 'D:/HermesData/external/paperclip', pin: '629281b1' },
  { name: 'ruflo', path: 'D:/HermesData/external/ruflo', pin: '2d4180f' }
]);

// 扫描范围：只扫集成产物（排除依赖、数据、构建产物与上游外部仓）
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'logs', 'dist', 'desktop-app', 'recordings', 'site', 'dist-sea']);
const SCAN_EXT = new Set(['.mjs', '.js', '.cjs', '.ts', '.json', '.md', '.ps1', '.xml', '.sql', '.txt']);

/** 「规则陈述文件」：它们合法地写出被排除仓的名字（主账声明 + 检查脚本 + 检查脚本单测 + 文件头规范）。
 *  这些不是集成产物的引用，扫描时排除；其余任何出现都算引用（M6 终检 grep 同口径）。 */
export const RULE_FILES = Object.freeze([
  'NOTICE.md',
  'scripts/license-check.mjs',
  'core/test-license-check.mjs',
  'docs/license-headers.md'
]);

/** 机械清单文件：内容是测试名等机器回显（G4 基线冻结清单），不是集成产物引用；
 *  但「测试名恰好含 ruvocal 字样」仍会被扫描命中，故按机械件豁免（M6 终检同口径）。 */
export const MECHANICAL_FILES = Object.freeze([
  'scripts/acceptance-baseline.json'
]);

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (SCAN_EXT.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const rel = p => path.relative(ROOT, p).replace(/\\/g, '/');

/** 1) NOTICE 主账：存在、单源、15 点条目齐、excluded 声明在。 */
export function checkNotice() {
  const problems = [];
  if (!fs.existsSync(NOTICE_PATH)) return { ok: false, problems: ['NOTICE.md 缺失（M1 必须建）'], entries: [] };
  const text = fs.readFileSync(NOTICE_PATH, 'utf8');
  const entries = text.split(/\r?\n/).filter(line => /^- \[(CrewVela|Paperclip|Ruflo)\]/.test(line));
  for (const point of MECHANISM_POINTS) {
    // 点号边界：前后只要不是 ASCII 字母数字即可（中文标点/顿号/括号都算边界）
    const hit = entries.some(line => new RegExp(`(^|[^A-Za-z0-9])${point}(?![0-9])`).test(line));
    if (!hit) problems.push(`NOTICE 缺 ${point} 条目（15 点必须各有入口条目）`);
  }
  if (!/ruvocal/.test(text) || !/excluded/.test(text)) problems.push('NOTICE 缺 ruvocal excluded 声明');
  const doubleSource = ['docs/notices.md', 'docs/NOTICE.md'].filter(p => fs.existsSync(path.join(ROOT, p)));
  if (doubleSource.length) problems.push(`NOTICE 出现双源：${doubleSource.join(', ')}（主账只能一处）`);
  return { ok: problems.length === 0, problems, entries: entries.map(l => l.slice(0, 120)) };
}

/** 2) 文件头出处：带 `Derived from` 的文件必须被 NOTICE 记账。 */
export function checkHeaders(files = null) {
  const problems = [];
  const list = files || walk(ROOT);
  const notice = fs.existsSync(NOTICE_PATH) ? fs.readFileSync(NOTICE_PATH, 'utf8') : '';
  const derived = [];
  for (const file of list) {
    let head = '';
    try {
      head = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 12).join('\n');
    } catch { continue; }
    if (!/Derived from\s+/.test(head)) continue;
    derived.push(rel(file));
    const basename = path.basename(file);
    if (!notice.includes(basename)) problems.push(`文件头声明了 Derived from，但 NOTICE 未记账：${rel(file)}`);
  }
  return { ok: problems.length === 0, problems, derived };
}

/** 规则陈述行：文档里合法说出「该仓被排除」的句子（不是引用）。 */
const RULE_STATEMENT = /(excluded|零引用|不读|不抄|不依赖|grep|规则|rule|=0)/i;

/** 3) ruvocal 零引用：代码/配置里出现即红；文档里只在「规则陈述句」中出现时放行。 */
export function checkRuvocal(files = null) {
  const list = files || walk(ROOT);
  const hits = [];
  const statements = [];
  for (const file of list) {
    if (RULE_FILES.includes(rel(file)) || MECHANICAL_FILES.includes(rel(file))) continue; // 规则陈述/机械清单文件不算引用
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!/ruvocal/i.test(text)) continue;
    const isDoc = path.extname(file).toLowerCase() === '.md';
    const lines = text.split(/[\r\n]+/);
    const offenders = lines
      .filter(line => /ruvocal/i.test(line))
      .filter(line => !(isDoc && RULE_STATEMENT.test(line)));
    if (offenders.length) hits.push(rel(file));
    else statements.push(rel(file));
  }
  return {
    ok: hits.length === 0,
    problems: hits.map(h => `ruvocal 引用：${h}`),
    hits,
    rule_statements: statements
  };
}

/** 4) 上游仓只读：git status 必须干净（缺失 = 跳过并如实记录）。 */
export function checkUpstreams(repos = UPSTREAM_REPOS) {
  const problems = [];
  const checked = [];
  const skipped = [];
  for (const repo of repos) {
    if (!fs.existsSync(repo.path)) { skipped.push(repo.name); continue; }
    try {
      const out = execFileSync('git', ['-C', repo.path, 'status', '--porcelain'], { encoding: 'utf8' });
      const head = execFileSync('git', ['-C', repo.path, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
      checked.push({ name: repo.name, head, pin: repo.pin, dirty: out.trim().length > 0 });
      if (out.trim()) problems.push(`上游仓 ${repo.name} 不干净（只读被破）：${out.trim().split(/\r?\n/).slice(0, 3).join(' | ')}`);
    } catch (e) {
      problems.push(`上游仓 ${repo.name} git 查询失败：${e.message}`);
    }
  }
  return { ok: problems.length === 0, problems, checked, skipped };
}

export function runAll() {
  const notice = checkNotice();
  const headers = checkHeaders();
  const ruvocal = checkRuvocal();
  const upstreams = checkUpstreams();
  const problems = [...notice.problems, ...headers.problems, ...ruvocal.problems, ...upstreams.problems];
  return {
    ok: problems.length === 0,
    problems,
    notice: { entries: notice.entries.length },
    headers: { derived: headers.derived },
    ruvocal: { hits: ruvocal.hits },
    upstreams: { checked: upstreams.checked, skipped: upstreams.skipped }
  };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const res = runAll();
  if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
  else if (res.ok) {
    console.log(`G3 PASS · NOTICE 条目=${res.notice.entries} · 派生文件=${res.headers.derived.length} · ruvocal=${res.ruvocal.hits.length} · 上游仓已核=${res.upstreams.checked.map(c => `${c.name}@${c.head}`).join(',') || '(无)'}${res.upstreams.skipped.length ? ` · 跳过=${res.upstreams.skipped.join(',')}` : ''}`);
  } else {
    console.error('G3 FAIL：');
    for (const p of res.problems) console.error(`  - ${p}`);
  }
  process.exit(res.ok ? 0 : 1);
}
