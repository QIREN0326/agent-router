// M6 · 回滚总表封版门单测（轨 D §8.2 / 尺 S8 / GX7）。
// 目的：门本身也要被门看住——不许虚构开关、不许把降级点说成有开关、不许总表漏行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ROLLBACK_ROWS, check, checkRow, buildMatrix, runtimeFiles, MATRIX_PATH, MATRIX_DOC, MATRIX_SCHEMA, ROOT
} from '../scripts/rollback-matrix.mjs';

const byId = id => ROLLBACK_ROWS.find(r => r.id === id);

test('M6 · 回滚总表门：声明的 18 条与代码现实逐条一致（exit 0 口径）', () => {
  const res = check();
  assert.equal(res.ok, true, res.problems.map(p => `[${p.kind}] ${p.id} ${p.detail}`).join('\n'));
  assert.equal(res.counts.rows, ROLLBACK_ROWS.length);
  assert.equal(res.counts.rows, res.counts.switch + res.counts.none + res.counts.ship + res.counts.revert);
});

test('M6 · switch 行：开关名必须在声明文件的代码里真的被读（反「虚构开关」）', () => {
  for (const row of ROLLBACK_ROWS.filter(r => r.kind === 'switch')) {
    assert.ok(row.env && row.file, `${row.id} 缺 env/file`);
    const text = fs.readFileSync(path.join(ROOT, row.file), 'utf8');
    assert.ok(text.includes(row.env), `${row.id}: ${row.file} 里没有 ${row.env}`);
    assert.ok(row.values && row.default, `${row.id} 必须写明取值与默认档（回滚判据依赖默认档）`);
    assert.equal(checkRow(row).length, 0, `${row.id} 应绿`);
  }
});

test('M6 · none 行：本仓「未实作」的开关名必须在运行路径代码里零出现（反「降级点伪装成有开关」）', () => {
  const files = runtimeFiles();
  assert.ok(files.length > 50, `扫描面异常偏小：${files.length}`);
  for (const row of ROLLBACK_ROWS.filter(r => r.kind === 'none')) {
    for (const name of row.absent_expect) {
      const hits = files.filter(f => fs.readFileSync(f, 'utf8').includes(name));
      assert.deepEqual(hits, [], `${name} 声称未实作，但出现在 ${hits.join(', ')}`);
    }
  }
});

test('M6 · 反作弊 A：伪造一个代码里不存在的开关 → 门必须红', () => {
  const fake = {
    id: 'phantom', component: '伪造开关', point: 'X', kind: 'switch',
    env: 'ROUTER_NOT_A_REAL_SWITCH', file: 'core/dispatch.mjs', values: 'on|off', default: 'on',
    action: '无', rto: '秒级'
  };
  const problems = checkRow(fake);
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.equal(problems[0].kind, 'phantom-switch');
});

test('M6 · 反作弊 B：把「其实存在的开关」写成未实作 → 门必须红', () => {
  const fake = {
    id: 'invented-absence', component: '伪造不存在', point: 'X', kind: 'none',
    absent_expect: ['ROUTER_SCHED'], artifact: 'core/dispatch.mjs',
    action: '无', rto: '不适用'
  };
  const problems = checkRow(fake);
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.equal(problems[0].kind, 'invented-absence');
  assert.match(problems[0].detail, /ROUTER_SCHED/);
});

test('M6 · 反作弊 C：缺回滚手段 / 缺落地件 → 门必须红', () => {
  const noArtifact = { id: 'no-file', kind: 'none', absent_expect: ['ROUTER_NOPE'], artifact: 'docs/nope.md', action: 'x', rto: 'y' };
  assert.equal(checkRow(noArtifact)[0].kind, 'missing-artifact');
  const noFields = { id: 'no-fields', kind: 'switch', env: 'ROUTER_SCHED', file: 'core/dispatch.mjs' };
  assert.equal(checkRow(noFields)[0].kind, 'incomplete');
});

test('M6 · 机读件与脚本声明一致，人读总表覆盖每行与每个开关名', () => {
  const frozen = JSON.parse(fs.readFileSync(MATRIX_PATH, 'utf8'));
  assert.equal(frozen.schema, MATRIX_SCHEMA);
  const key = r => `${r.id}|${r.kind}|${r.env || ''}|${r.file || r.artifact || ''}`;
  assert.deepEqual(frozen.rows.map(key).sort(), ROLLBACK_ROWS.map(key).sort());
  // --write 重建结果必须稳定（防「写一次漂一次」）
  assert.deepEqual(buildMatrix().rows.map(key).sort(), ROLLBACK_ROWS.map(key).sort());

  const doc = fs.readFileSync(MATRIX_DOC, 'utf8');
  for (const row of ROLLBACK_ROWS) {
    assert.ok(doc.includes(row.id), `总表缺行：${row.id}`);
    if (row.env) assert.ok(doc.includes(row.env), `总表缺开关名：${row.env}`);
    for (const name of row.absent_expect || []) assert.ok(doc.includes(name), `总表缺「未实作」声明：${name}`);
  }
});
