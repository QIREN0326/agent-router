// G3 许可证门单测（M1 许可证建制）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkNotice, checkHeaders, checkRuvocal, checkUpstreams, runAll, MECHANISM_POINTS, ROOT } from '../scripts/license-check.mjs';

test('G3 · NOTICE 主账：单源、15 点条目齐、ruvocal excluded 在册', () => {
  const res = checkNotice();
  assert.equal(res.ok, true, res.problems.join('; '));
  assert.ok(res.entries.length >= MECHANISM_POINTS.length);
  const text = fs.readFileSync(path.join(ROOT, 'NOTICE.md'), 'utf8');
  for (const point of MECHANISM_POINTS) assert.match(text, new RegExp(`(^|[^A-Za-z0-9])${point}(?![0-9])`), `缺 ${point}`);
  assert.match(text, /excluded[：:]/);
  assert.equal(fs.existsSync(path.join(ROOT, 'docs', 'notices.md')), false, '主账只能一处');
});

test('G3 · 文件头出处：带 Derived from 的文件必须被 NOTICE 记账（双向对齐）', () => {
  const res = checkHeaders();
  assert.equal(res.ok, true, res.problems.join('; '));
  assert.ok(res.derived.length >= 5, `M1 派生件应已留头，实际 ${res.derived.length}`);
  // 反例：临时造一个未记账的派生文件 → 必须报红
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-hdr-'));
  const rogue = path.join(dir, 'rogue.mjs');
  fs.writeFileSync(rogue, '// Derived from somewhere@deadbee path.ts:1 (MIT); rewritten for Alma.\nexport {};\n', 'utf8');
  const bad = checkHeaders([rogue]);
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /未记账/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('G3 · ruvocal 零引用（集成产物）', () => {
  const res = checkRuvocal();
  assert.equal(res.ok, true, res.problems.join('; '));
  assert.equal(res.hits.length, 0);
});

test('G3 · 三家上游仓只读（git status 干净）；缺失如实跳过不谎报', () => {
  const real = checkUpstreams();
  assert.equal(real.ok, true, real.problems.join('; '));
  for (const repo of real.checked) {
    assert.equal(repo.dirty, false, `${repo.name} 不干净`);
    assert.equal(repo.head, repo.pin, `${repo.name} pin 漂移（应 ${repo.pin}）`);
  }
  const fake = checkUpstreams([{ name: 'ghost', path: path.join(os.tmpdir(), 'no-such-repo-xyz'), pin: 'x' }]);
  assert.equal(fake.ok, true);
  assert.deepEqual(fake.skipped, ['ghost']);
  assert.deepEqual(fake.checked, []);
});

test('G3 · 总门 runAll：一次跑完四项判据', () => {
  const res = runAll();
  assert.equal(res.ok, true, res.problems.join('; '));
  assert.equal(res.ruvocal.hits.length, 0);
  assert.ok(res.notice.entries >= 15);
});
