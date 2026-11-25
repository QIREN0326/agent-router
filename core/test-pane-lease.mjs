// B-P0a · pane 级租约单测（纯文件锁；不触网、不触 herdr）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquirePaneLease, releasePaneLease, readPaneLease, leasePath,
  appendAudit, auditFile, lockDir, readOccupant, writeOccupant, clearOccupant,
  DEFAULT_TTL_MS
} from '../core/pane-lease.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pane-lease-'));
const envFor = dir => ({ ROUTER_PANE_LOCK_DIR: dir });

test('acquire：首次成功、写盘、审计落行；同 pane 第二张票被拒且回报 holder', () => {
  const env = envFor(tmpDir());
  const a = acquirePaneLease({ paneId: 'w1:pA', ticket: 'T1', env, pid: process.pid });
  assert.equal(a.ok, true);
  assert.equal(readPaneLease('w1:pA', env).ticket, 'T1');
  const b = acquirePaneLease({ paneId: 'w1:pA', ticket: 'T2', env, pid: process.pid });
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'held');
  assert.equal(b.holder.ticket, 'T1');
  const audit = fs.readFileSync(auditFile(env), 'utf8');
  assert.match(audit, /"event":"lease:acquired"/);
  assert.match(audit, /"event":"lease:rejected"/);
});

test('不同 pane 互不影响；release 只认自己的 owner+pid+ticket', () => {
  const env = envFor(tmpDir());
  const a = acquirePaneLease({ paneId: 'w1:pA', ticket: 'T1', env });
  const b = acquirePaneLease({ paneId: 'w1:pB', ticket: 'T2', env });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(releasePaneLease({ ...a.lease, ticket: 'T9' }, env), false);
  assert.ok(readPaneLease('w1:pA', env));
  assert.equal(releasePaneLease(a.lease, env), true);
  assert.equal(readPaneLease('w1:pA', env), null);
  assert.equal(b.ok, true);
  releasePaneLease(b.lease, env);
  assert.match(fs.readFileSync(auditFile(env), 'utf8'), /"event":"lease:released"/);
});

test('过期租约自动回收；持有进程已死也回收', () => {
  const dir = tmpDir();
  const env = envFor(dir);
  const past = new Date(Date.now() - 60_000).toISOString();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(leasePath('w1:pX', env), JSON.stringify({ paneId: 'w1:pX', owner: 'router', ticket: 'OLD', pid: process.pid, expiresAt: past }));
  const a = acquirePaneLease({ paneId: 'w1:pX', ticket: 'T1', env, now: Date.now() });
  assert.equal(a.ok, true);
  releasePaneLease(a.lease, env);

  fs.writeFileSync(leasePath('w1:pY', env), JSON.stringify({ paneId: 'w1:pY', owner: 'router', ticket: 'DEAD', pid: 999999, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  const b = acquirePaneLease({ paneId: 'w1:pY', ticket: 'T2', env, now: Date.now() });
  assert.equal(b.ok, true);
  assert.match(fs.readFileSync(auditFile(env), 'utf8'), /"event":"lease:reclaimed"/);
});

test('TTL 与路径：默认 15 分钟；pane_id 特殊字符被安全化', () => {
  assert.equal(DEFAULT_TTL_MS, 15 * 60 * 1000);
  const env = envFor(tmpDir());
  assert.match(leasePath('w1:pA/B', env), /w1_pA_B\.lease\.json$/);
  assert.match(lockDir(env), /pane-lease-|pane-locks/);
});

test('占用标记：写/读/清；owner 原样保留', () => {
  const env = envFor(tmpDir());
  writeOccupant('w1:pA', { owner: 'alma', note: 'chat open' }, env);
  assert.equal(readOccupant('w1:pA', env).owner, 'alma');
  clearOccupant('w1:pA', env);
  assert.equal(readOccupant('w1:pA', env), null);
});

test('审计失败不抛错（目录不可写时 fail-open）', () => {
  const file = path.join(tmpDir(), 'not-a-dir');
  fs.writeFileSync(file, 'x');
  const env = { ROUTER_PANE_AUDIT_FILE: path.join(file, 'audit.jsonl') };
  assert.doesNotThrow(() => appendAudit({ event: 'x' }, env));
});
