#!/usr/bin/env node
// G7 契约快照门：core/tools.mjs 的工具 schema 快照（含 M1 预留位）。
// Alma original。
//
// 用法：
//   node scripts/schema-snapshot.mjs --write            # 重写快照（改动需在 ledger 说明并签字）
//   node scripts/schema-snapshot.mjs --check            # 与快照比对：exit 0 = 一致（G7 绿）
//   node scripts/schema-snapshot.mjs --check --json     # 机器可读
//
// 纪律：只增不改。新增工具/字段 → 重写快照并落账；改/删已有字段 → 必须走「快照更新签字」，
// 否则 G7 红（阻断进阶）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_SCHEMAS } from '../core/tools.mjs';
import { reservedContract } from '../core/tool-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SNAPSHOT_PATH = path.join(HERE, '..', 'docs', 'tools-schema-snapshot.json');
export const MANIFEST_PATH = path.join(HERE, '..', 'alma', 'mcp', 'board-tools.manifest.json');
export const SNAPSHOT_SCHEMA = 'tools-schema-snapshot/v1';

const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

/** 生成快照对象（工具表排序：名字升序，保证 diff 稳定）。 */
export function buildSnapshot() {
  const tools = {};
  for (const name of Object.keys(TOOL_SCHEMAS).sort()) {
    const def = TOOL_SCHEMAS[name];
    tools[name] = { description: def.description, inputSchema: def.inputSchema };
  }
  return {
    schema: SNAPSHOT_SCHEMA,
    generatedFrom: 'core/tools.mjs',
    reserved: reservedContract(),
    tools
  };
}

// 快照与实时都走同一路径生成（键序一致），所以直接 JSON.stringify 即为稳定比对。
const stable = value => JSON.stringify(value, null, 2);

/** 逐工具比对：新增/缺失/变更分开报，便于「只增不改」判定。 */
export function diffSnapshot(expected, actual) {
  const problems = [];
  const exp = expected?.tools || {};
  const act = actual?.tools || {};
  const added = Object.keys(act).filter(n => !(n in exp));
  const removed = Object.keys(exp).filter(n => !(n in act));
  const changed = Object.keys(exp).filter(n => n in act && stable(exp[n]) !== stable(act[n]));
  for (const n of added) problems.push({ kind: 'added', tool: n, detail: 'snapshot is missing a live tool（新增须重写快照并落账）' });
  for (const n of removed) problems.push({ kind: 'removed', tool: n, detail: 'snapshot has a tool that no longer exists in core/tools.mjs' });
  for (const n of changed) problems.push({ kind: 'changed', tool: n, detail: 'tool schema differs from the frozen snapshot' });
  if (stable(expected?.reserved) !== stable(actual?.reserved)) {
    problems.push({ kind: 'reserved', detail: 'reserved 预留位段（P1 15 错误码 / C4 三工具）与 core/tool-contract.mjs 不一致' });
  }
  if (expected?.schema !== SNAPSHOT_SCHEMA) problems.push({ kind: 'schema', detail: `snapshot schema mismatch: ${expected?.schema}` });
  return { ok: problems.length === 0, problems, added, removed, changed };
}

/** Alma 侧 MCP manifest 镜像（D14）：与快照同源，arm 同一份工具面。 */
export function buildManifest(snap = buildSnapshot()) {
  return {
    schema: 'alma-mcp-manifest/v1',
    source: 'docs/tools-schema-snapshot.json',
    contract_version: 1,
    tools: Object.entries(snap.tools).map(([name, def]) => ({ name, description: def.description, inputSchema: def.inputSchema })),
    reserved: snap.reserved
  };
}

function write() {
  const snap = buildSnapshot();
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snap, null, 2)}\n`, 'utf8');
  const manifest = buildManifest(snap);
  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    written: [SNAPSHOT_PATH, MANIFEST_PATH].map(p => path.relative(process.cwd(), p)),
    tools: Object.keys(snap.tools).length,
    reserved_error_codes: snap.reserved.p1_error_codes.length,
    reserved_c4_tools: snap.reserved.c4_tool_placeholders.length,
    reserved_p3_tools: (snap.reserved.p3_tool_placeholders || []).length,
    reserved_p4_tools: (snap.reserved.p4_tool_placeholders || []).length
  }));
}

/** manifest 镜像与快照一致（漂移即 G7 红）。 */
function checkManifest(snap) {
  let onDisk;
  try { onDisk = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); }
  catch { return [{ kind: 'manifest', detail: `Alma manifest 缺失或不可解析：${path.relative(process.cwd(), MANIFEST_PATH)}` }]; }
  const expected = buildManifest(snap);
  return stable(onDisk) === stable(expected)
    ? []
    : [{ kind: 'manifest', detail: 'Alma manifest 与契约快照不一致（重新 --write 并落账）' }];
}

function check() {
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const actual = buildSnapshot();
  const res = diffSnapshot(expected, actual);
  const manifestProblems = checkManifest(actual);
  if (manifestProblems.length) res.problems.push(...manifestProblems);
  res.ok = res.problems.length === 0;
  if (flag('--json')) console.log(JSON.stringify(res, null, 2));
  else if (res.ok) console.log(`G7 PASS · tools=${Object.keys(actual.tools).length} · reserved=${actual.reserved.p1_error_codes.length}+${actual.reserved.c4_tool_placeholders.length}+${(actual.reserved.p3_tool_placeholders || []).length}+${(actual.reserved.p4_tool_placeholders || []).length}（P1码+C4+P3+P4） · snapshot=${path.relative(process.cwd(), SNAPSHOT_PATH)}`);
  else {
    console.error('G7 FAIL · 契约快照与实现不一致（只增不改；变更须签字）：');
    for (const p of res.problems) console.error(`  - [${p.kind}] ${p.tool || p.detail}${p.tool ? `：${p.detail}` : ''}`);
  }
  process.exit(res.ok ? 0 : 1);
}

// 只在被直接调用时跑 CLI；被 import（单测）时只导出函数。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  if (flag('--write')) write();
  else if (flag('--check')) check();
  else {
    console.error('usage: node scripts/schema-snapshot.mjs --write | --check [--json]');
    process.exit(2);
  }
}
