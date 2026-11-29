#!/usr/bin/env node
// M6 · 回滚总表封版门（轨 D §8.2 + 尺 S8「回滚总表开关与代码一致」+ GX7）。
// Alma original。
//
// 用法：
//   node scripts/rollback-matrix.mjs --write    # 冻结机读件 docs/retirement/rollback-matrix.json
//   node scripts/rollback-matrix.mjs --check    # 校验：总表 ⇄ 代码 ⇄ 文档 三处一致（exit 0 = 绿）
//   node scripts/rollback-matrix.mjs --json     # 机器可读（进 ledger）
//
// 判据（M6/S8）：
//   1. kind=switch：声明的 env 名必须真的在声明的代码文件里被读（文档不许**虚构**开关）；
//   2. kind=none：声明的「本仓未实作的开关名」必须在代码里**零出现**（文档不许把降级点说成有开关）；
//   3. kind=ship/revert：声明的落地件（脚本/文档）必须在仓内（回滚路径不许只写在纸上）；
//   4. 冻结机读件（docs/retirement/rollback-matrix.json）与脚本声明逐条一致（防静默改口径）；
//   5. 人读总表（docs/rollback-matrix.md）必须覆盖每一条 row id 与每个 env 名（防总表漏行）。
//
// 只读：本脚本不写 prod、不读 secrets；--write 只写 docs/ 下的机读件。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..');
export const MATRIX_PATH = path.join(ROOT, 'docs', 'retirement', 'rollback-matrix.json');
export const MATRIX_DOC = path.join(ROOT, 'docs', 'rollback-matrix.md');
export const MATRIX_SCHEMA = 'rollback-matrix/v1';

/**
 * 回滚总表（封版口径，M6 冻结）。
 *   kind: 'switch' = 运行态开关（代码内可读，秒级回退）
 *         'ship'   = 发布面（exe / 链接 / 启动器，分钟级回退）
 *         'none'   = 无运行开关（点已降级为 skill，或库已落地但未接运行路径）
 *         'revert' = 分支级 revert（删退役件等结构性改动）
 *   absent_expect: kind=none 时，声明「本仓不应存在」的开关名（门禁断言其零出现）。
 *   artifact: 回滚手段的落地件（脚本或文档），必须真实存在。
 */
export const ROLLBACK_ROWS = Object.freeze([
  {
    id: 'state-read', component: '状态源读（旧 Board ↔ Alma 状态源）', point: 'M2', kind: 'switch',
    env: 'ROUTER_STATE', file: 'core/alma-store.mjs', values: 'legacy | alma', default: 'legacy',
    action: '切回旧 Board 读路径（`legacy` 是默认档，回滚=不设或显式 legacy）', rto: '秒级（env 档位，无数据迁移）', drill: 'M2 影子读对拍；M6 复跑 `node --test core/test-alma-store.mjs`'
  },
  {
    id: 'state-shadow', component: '影子双写（只写不读）', point: 'M1', kind: 'switch',
    env: 'ROUTER_STATE_SHADOW', file: 'core/state-store.mjs', values: '1 | on | true ↔ 未设', default: '未设（关）',
    action: '关闭即零残留（影子只写不读，Board 始终唯一真源）', rto: '秒级', drill: 'M1/M2 影子探针；`node --test core/test-state-store.mjs`'
  },
  {
    id: 'admission', component: '准入（P1 facts→decision）', point: 'P1', kind: 'switch',
    env: 'ROUTER_ADMISSION', file: 'core/admission.mjs', values: 'table | legacy', default: 'table',
    action: '`legacy` = 旁路放行（回旧准入）', rto: '秒级', drill: 'M2 15 码表驱动 + 旁路用例；`node --test core/test-admission.mjs`'
  },
  {
    id: 'mcp-session', component: '会话 MCP 三工具（C4）', point: 'C4', kind: 'switch',
    env: 'ROUTER_MCP_SESSION', file: 'core/session-tools.mjs', values: '1 | on | true ↔ 未设', default: '未设（不挂）',
    action: '关闭 = 回旧工具面（RPC 旧路径仍在）', rto: '秒级', drill: 'M2 三级回执 + stdio e2e；`node --test core/test-session-tools.mjs core/test-mcp-direct.mjs`'
  },
  {
    id: 'mcp-direct', component: 'board MCP 传输形态（直连 ↔ RPC）', point: 'C4/M2', kind: 'switch',
    env: 'ROUTER_MCP_DIRECT', file: 'lib/board-server.mjs', values: '1 | on | true ↔ 未设', default: '未设（= RPC 形态）',
    action: '关 = 回 `core/rpc.mjs` 旧传输（该件仍在运行路径，见 `docs/m6-retirement.md`）', rto: '秒级', drill: 'M2 直连 vs RPC 对拍；`node --test core/test-mcp-direct.mjs`'
  },
  {
    id: 'sched', component: '派发面（Alma 原生 ↔ 旧 Scheduler）', point: 'P2/C1', kind: 'switch',
    env: 'ROUTER_SCHED', file: 'core/dispatch.mjs', values: 'alma | legacy', default: 'alma',
    action: '`legacy` = 旧 `core/scheduler.mjs`（逐字未改，一键回旧）', rto: '秒级（env 档位）', drill: 'M3/M4 双轨对拍差异=0；`ROUTER_SCHED=legacy node --test core/test.mjs`'
  },
  {
    id: 'lease', component: '租约回收（C1 心跳/过期）', point: 'C1', kind: 'switch',
    env: 'ROUTER_LEASE', file: 'core/lease.mjs', values: 'on | off', default: 'on',
    action: '`off` = fail-safe（不回收只告警）', rto: '秒级', drill: 'M3 过期回收用例；`node --test core/test-lease.mjs`'
  },
  {
    id: 'recover', component: '崩溃重放（S0 replay）', point: 'M4', kind: 'switch',
    env: 'ROUTER_RECOVER', file: 'router.mjs', values: 'replay ↔ 未设/其它', default: '未设（中断即判失败，旧语义）',
    action: '去掉 `replay` = 回旧默认（不重放）', rto: '秒级', drill: 'M4 `core/recover.mjs` 语义对齐用例；`node --test core/test-sched-native.mjs`'
  },
  {
    id: 'governance-off', component: 'P3 结算 + P4 预算（整体摘除）', point: 'P3/P4', kind: 'switch',
    env: 'ROUTER_GOVERNANCE', file: 'router.mjs', values: 'off ↔ 未设', default: '未设（= 挂载）',
    action: '`off` = P3/P4 整体不挂（legacy 行为）', rto: '秒级', drill: 'M4 三档演练（off/monitor/enforce）；`node --test core/test-governance-p34.mjs`'
  },
  {
    id: 'governance-mode', component: 'P4 预算硬停档（monitor ↔ enforce）', point: 'P4', kind: 'switch',
    env: 'ROUTER_GOVERNANCE_MODE', file: 'core/governance.mjs', values: 'monitor | enforce', default: 'monitor',
    action: '回 `monitor`（只记不拦）', rto: '秒级', drill: 'M4 两档对照用例；`node --test core/test-governance-p34.mjs`'
  },
  {
    id: 'herdr-legacy', component: 'herdr 席位（M1 已退役）', point: 'M1', kind: 'switch',
    env: 'ROUTER_HERDR_LEGACY', file: 'core/magpie-route.mjs', values: '1 ↔ 未设', default: '未设（退役生效）',
    action: '仅一次性排障开关（不影响 router 派发，席位已无）', rto: '秒级', drill: '`node --test core/test-herdr-retirement.mjs`'
  },
  {
    id: 'prod-exe-link', component: 'prod 切流（稳定链 → exe）', point: 'M5', kind: 'ship',
    target: 'router-m4.exe', fallback: 'router-l20.exe（再退一档 router.exe，legacy）',
    artifact: 'scripts/New-RouterProdSymlink.ps1',
    action: '停进程（`cmd //c "taskkill /PID <pid>"`，非强制）→ `New-RouterProdSymlink.ps1 -Target router-l20.exe` → VBS 拉起', rto: '≤5 分钟（M5 实测 ≈3 秒）', drill: 'M4 S7b 演练 + M5 §7 实测（461/443ms 重指）'
  },
  {
    id: 'rpc-retirement', component: '退役件（rpc / *-main / scheduler 物理删除）', point: 'M5-deferred', kind: 'revert',
    artifact: 'docs/m6-retirement.md',
    action: '分支级 `git revert` 退役提交序列（本阶**未**删除任何一个文件，无 revery 对象）', rto: '分钟级', drill: 'M6 评估：物理删除需基线重冻双签，未签 → 登记延后（`docs/m6-retirement.md`）'
  },
  {
    id: 'claims9', component: 'Claims 9 态（R4）', point: 'R4', kind: 'none',
    absent_expect: ['ROUTER_CLAIMS'], artifact: 'core/claims9.mjs',
    action: '无运行开关：`core/claims9.mjs` 是库（消费者=单测），未接运行路径 → 回滚=revert 该件', rto: '分钟级（revert）', drill: '`node --test core/test-claims9.mjs`'
  },
  {
    id: 'settle-p3', component: '结算账本 P3（单独摘除粒度）', point: 'P3', kind: 'none',
    absent_expect: ['ROUTER_SETTLE'], artifact: 'core/governance-p34.mjs',
    action: '无独立开关：摘除粒度由 `ROUTER_GOVERNANCE=off` 承担（P3/P4 同生同死）', rto: '秒级（经 governance-off）', drill: '`node --test core/test-governance-p34.mjs`'
  },
  {
    id: 'budget-r5', component: '预算阶梯 / 终封（R5）', point: 'R5', kind: 'none',
    absent_expect: ['ROUTER_BUDGET'], artifact: 'alma/skills/budget-ladder/SKILL.md',
    action: 'M4 已降级为 skill 规则 + 手工验收 → **无运行态可回滚**；P4 硬停面仍由 governance 两档承担', rto: '不适用（无运行件）', drill: '`docs/deployment-checklist.md` §3-R5 手工验收四项'
  },
  {
    id: 'liveness-p5', component: '看门狗 / liveness（P5）', point: 'P5', kind: 'none',
    absent_expect: ['ROUTER_LIVENESS'], artifact: 'alma/skills/watchdog-liveness/SKILL.md',
    action: 'M4 已降级为 skill 规则 + 手工验收 → 无运行态可回滚；既有 `router-prod-watchdog.ps1` 不属本项（M5 只读观测）', rto: '不适用（无运行件）', drill: '`docs/deployment-checklist.md` §3-P5 手工验收四项'
  },
  {
    id: 'verify-gate-c3', component: '宿主验收闸（C3）', point: 'C3', kind: 'none',
    absent_expect: ['ROUTER_VERIFY_GATE'], artifact: 'alma/skills/host-acceptance-gate/SKILL.md',
    action: 'M4 已降级为 skill 规则 + 手工验收 → 无运行件；验收语义复用 `core/verified-loop.mjs`', rto: '不适用（无运行件）', drill: '`docs/deployment-checklist.md` §3-C3 手工验收四项'
  }
]);

// 扫描口径：只看**会进运行路径**的第一方模块（.mjs），排除测试/构建产物/数据日志/上游外部仓。
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'logs', 'dist', 'desktop-app', 'recordings', 'site', 'dist-sea', '.venv', 'dsh-web']);
const SCAN_ROOTS = ['router.mjs', 'core', 'lib', 'bin'];
const SCAN_EXTS = new Set(['.mjs', '.js', '.cjs']);

/** 规则陈述文件：它们合法地写出「不存在的开关名」（本脚本 + 总表），扫描时排除。 */
export const RULE_FILES = Object.freeze(['scripts/rollback-matrix.mjs', 'docs/rollback-matrix.md']);

export const rel = p => path.relative(ROOT, p).replace(/\\/g, '/');

function walk(target, out = []) {
  const abs = path.join(ROOT, target);
  let stat;
  try { stat = fs.statSync(abs); } catch { return out; }
  if (stat.isFile()) { if (SCAN_EXTS.has(path.extname(abs).toLowerCase())) out.push(abs); return out; }
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(path.posix.join(target, entry.name), out); continue; }
    if (!SCAN_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    const relPath = path.posix.join(target.split(path.sep).join('/'), entry.name);
    if (RULE_FILES.includes(relPath)) continue;
    out.push(path.join(ROOT, relPath));
  }
  return out;
}

/** 运行路径代码文件清单（用于「开关名零出现」断言）。 */
export function runtimeFiles() {
  const out = [];
  for (const root of SCAN_ROOTS) walk(root, out);
  return out;
}

const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** 单行校验：一条 row 是否与代码现实一致。 */
export function checkRow(row, { files = null } = {}) {
  const problems = [];
  const base = { id: row.id, kind: row.kind };
  if (!row.action || !row.rto) problems.push({ ...base, kind: 'incomplete', detail: '缺 action/rto（回滚手段与 RTO 必须写明）' });
  if (row.kind === 'switch') {
    if (!row.env || !row.file) { problems.push({ ...base, kind: 'incomplete', detail: 'kind=switch 必须给 env 与 file' }); return problems; }
    if (!fs.existsSync(path.join(ROOT, row.file))) {
      problems.push({ ...base, kind: 'missing-file', detail: `开关落点文件不在仓内：${row.file}` });
      return problems;
    }
    if (!read(row.file).includes(row.env)) {
      problems.push({ ...base, kind: 'phantom-switch', detail: `总表声明 ${row.env}，但 ${row.file} 里没有该开关（文档虚构开关）` });
    }
  }
  if (row.kind === 'none') {
    if (!row.artifact || !fs.existsSync(path.join(ROOT, row.artifact))) {
      problems.push({ ...base, kind: 'missing-artifact', detail: `回滚/降级落地件不在仓内：${row.artifact}` });
    }
    if (!row.absent_expect?.length) problems.push({ ...base, kind: 'incomplete', detail: 'kind=none 必须给 absent_expect（本仓不应存在的开关名）' });
    const list = files || runtimeFiles();
    for (const name of row.absent_expect || []) {
      const hits = list.filter(f => { try { return fs.readFileSync(f, 'utf8').includes(name); } catch { return false; } });
      if (hits.length) {
        problems.push({ ...base, kind: 'invented-absence', detail: `总表称 ${name} 未实作，但代码里有读数：${hits.map(rel).join(', ')}` });
      }
    }
  }
  if (row.kind === 'ship' || row.kind === 'revert') {
    if (!row.artifact || !fs.existsSync(path.join(ROOT, row.artifact))) {
      problems.push({ ...base, kind: 'missing-artifact', detail: `回滚路径落地件不在仓内：${row.artifact}` });
    }
  }
  if (!['switch', 'none', 'ship', 'revert'].includes(row.kind)) {
    problems.push({ ...base, kind: 'bad-kind', detail: `未知 kind=${row.kind}` });
  }
  return problems;
}

export function buildMatrix(rows = ROLLBACK_ROWS) {
  let head = null;
  try { head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { head = null; }
  return {
    schema: MATRIX_SCHEMA,
    frozenAt: new Date().toISOString().slice(0, 10),
    head,
    source: 'scripts/rollback-matrix.mjs',
    doc: 'docs/rollback-matrix.md',
    rows: rows.map(r => ({ ...r }))
  };
}

export function check(rows = ROLLBACK_ROWS) {
  const problems = [];
  const files = runtimeFiles();
  for (const row of rows) problems.push(...checkRow(row, { files }));

  // 冻结机读件 ⇄ 脚本声明（防静默改口径）
  let frozen = null;
  try { frozen = JSON.parse(fs.readFileSync(MATRIX_PATH, 'utf8')); } catch { problems.push({ kind: 'manifest', detail: `机读件缺失或不可解析：${rel(MATRIX_PATH)}` }); }
  if (frozen) {
    if (frozen.schema !== MATRIX_SCHEMA) problems.push({ kind: 'manifest', detail: `schema 不符（${frozen.schema}）` });
    const key = r => `${r.id}|${r.kind}|${r.env || ''}|${r.file || r.artifact || ''}`;
    const declared = rows.map(key).sort();
    const onDisk = (frozen.rows || []).map(key).sort();
    if (JSON.stringify(declared) !== JSON.stringify(onDisk)) {
      problems.push({ kind: 'manifest', detail: '机读件与脚本声明不一致（口径漂移；改动须先 --write 并落账）' });
    }
  }

  // 人读总表覆盖（防总表漏行 / 漏开关）
  if (!fs.existsSync(MATRIX_DOC)) problems.push({ kind: 'doc', detail: `人读总表缺失：${rel(MATRIX_DOC)}` });
  else {
    const doc = read('docs/rollback-matrix.md');
    for (const row of rows) {
      if (!doc.includes(row.id)) problems.push({ kind: 'doc', detail: `总表缺行：${row.id}（${row.component}）` });
      if (row.env && !doc.includes(row.env)) problems.push({ kind: 'doc', detail: `总表缺开关名：${row.env}（row=${row.id}）` });
      for (const name of row.absent_expect || []) {
        if (!doc.includes(name)) problems.push({ kind: 'doc', detail: `总表缺「未实作」声明：${name}（row=${row.id}）` });
      }
    }
  }

  const counts = {
    rows: rows.length,
    switch: rows.filter(r => r.kind === 'switch').length,
    none: rows.filter(r => r.kind === 'none').length,
    ship: rows.filter(r => r.kind === 'ship').length,
    revert: rows.filter(r => r.kind === 'revert').length
  };
  return { ok: problems.length === 0, problems, counts, scanned_files: files.length };
}

function write() {
  const matrix = buildMatrix();
  fs.mkdirSync(path.dirname(MATRIX_PATH), { recursive: true });
  fs.writeFileSync(MATRIX_PATH, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    written: rel(MATRIX_PATH), head: matrix.head, rows: matrix.rows.length,
    switch: matrix.rows.filter(r => r.kind === 'switch').map(r => r.env),
    none: matrix.rows.filter(r => r.kind === 'none').flatMap(r => r.absent_expect)
  }));
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  if (argv.includes('--write')) write();
  else if (argv.includes('--check')) {
    const res = check();
    if (argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else if (res.ok) console.log(`✔ 回滚总表门 · rows=${res.counts.rows}（switch=${res.counts.switch} · none=${res.counts.none} · ship=${res.counts.ship} · revert=${res.counts.revert}）· 扫描文件=${res.scanned_files} · 机读件=${rel(MATRIX_PATH)}`);
    else {
      console.error('✖ 回滚总表门失败：');
      for (const p of res.problems) console.error(`  - [${p.kind}] ${p.id || ''} ${p.detail}`);
    }
    process.exit(res.ok ? 0 : 1);
  } else {
    console.error('usage: node scripts/rollback-matrix.mjs --write | --check [--json]');
    process.exit(2);
  }
}
