// G7 契约快照门单测（M1 ①）。
// 验收口径（spec M1 验收）：schema 快照含预留位（P1 15 错误码 / C4 三工具占位）；只增不改。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_SCHEMAS } from './tools.mjs';
import { P1_ERROR_CODES, C4_TOOL_PLACEHOLDERS, reservedContract } from './tool-contract.mjs';
import { buildSnapshot, buildManifest, diffSnapshot, SNAPSHOT_PATH, MANIFEST_PATH } from '../scripts/schema-snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('G7 · 预留位齐：P1 15 错误码 + C4 三工具占位（含三级回执）', () => {
  assert.equal(P1_ERROR_CODES.length, 15);
  assert.equal(new Set(P1_ERROR_CODES).size, 15, '错误码不得重复');
  assert.ok(P1_ERROR_CODES.every(c => /^ADMISSION_DENIED_[A-Z_]+$/.test(c)));
  assert.equal(C4_TOOL_PLACEHOLDERS.length, 3);
  for (const t of C4_TOOL_PLACEHOLDERS) {
    assert.equal(t.status, 'reserved');
    assert.ok(t.receipt_levels.includes('accepted') && t.receipt_levels.includes('terminal'));
  }
  assert.deepEqual(reservedContract().p1_error_codes, [...P1_ERROR_CODES]);
});

test('G7 · 快照覆盖全部工具，磁盘快照 == 实时 schema（diff=0）', () => {
  const snap = buildSnapshot();
  assert.deepEqual(Object.keys(snap.tools).sort(), Object.keys(TOOL_SCHEMAS).sort());
  const onDisk = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const res = diffSnapshot(onDisk, snap);
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  // 快照本身必须是可提交的纯文本（不写时间戳，避免无意义 diff）
  assert.equal(JSON.stringify(onDisk).includes('generatedAt'), false);
});

test('G7 · 只增不改：改一个 description 或删一个工具都会被判红', () => {
  const snap = buildSnapshot();
  const mutated = JSON.parse(JSON.stringify(snap));
  const first = Object.keys(mutated.tools)[0];
  mutated.tools[first].description = `${mutated.tools[first].description} (drift)`;
  const changed = diffSnapshot(mutated, snap);
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.changed, [first]);

  const dropped = JSON.parse(JSON.stringify(snap));
  delete dropped.tools[first];
  const missing = diffSnapshot(dropped, snap);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.added, [first]);

  const reservedDrift = JSON.parse(JSON.stringify(snap));
  reservedDrift.reserved.p1_error_codes = reservedDrift.reserved.p1_error_codes.slice(0, 14);
  const badReserved = diffSnapshot(reservedDrift, snap);
  assert.equal(badReserved.ok, false);
  assert.ok(badReserved.problems.some(p => p.kind === 'reserved'));
});

test('G7 · Alma 侧 manifest 镜像（D14）与快照同源', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.schema, 'alma-mcp-manifest/v1');
  assert.equal(manifest.tools.length, Object.keys(TOOL_SCHEMAS).length);
  assert.deepEqual(manifest, buildManifest(buildSnapshot()));
  assert.equal(fs.existsSync(path.join(HERE, '..', 'alma', 'skills')), true, 'alma/ 资产镜像必须在仓内');
});
