// herdr 席位退役（M1「零 Hermes」铁律）验收。
// 口径：生产派发路径里不再有 herdr 席位；任何会真起外部 hermes/herdr 进程的默认路径都被闸住；
//       适配器模块本身留待 M4 删除（其单测仍绿，见 core/test-herdr.mjs）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { dispatchByRoute, listHerdrAgents, HERDR_RETIRED } from './magpie-route.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('退役 · router.mjs 不再接 herdr：无适配器 import、无席位注册、无 pane 准入', () => {
  const src = read('router.mjs');
  assert.equal(/from '\.\/lib\/herdr\.mjs'/.test(src), false, 'router 不得 import herdr 适配器');
  assert.equal(/from '\.\/core\/pane-lease\.mjs'/.test(src), false, 'router 不得取 pane 租约');
  assert.equal(/runHerdr|admitHerdrTask|releasePaneLease/.test(src), false, '不得再有 herdr 派发/准入调用');
  assert.equal(/resultFile/.test(src), false, '她的结果文件收割路径已退役');
  assert.equal(/CFG\.herdr/.test(src), false, '不再读 herdr 配置');
});

test('退役 · `--agents herdr` 被明确拒绝（exit 2，可读原因，不静默降级）', () => {
  const res = spawnSync(process.execPath, ['router.mjs', 'x', '--agents', 'herdr'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000
  });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /未知子代理: herdr/);
});

test('退役 · 配置面不再有 herdr 段（本地直调是唯一路径）', () => {
  const cfg = loadConfig();
  assert.equal('herdr' in cfg, false);
  const src = read('lib/config.mjs');
  assert.equal(/HERDR/.test(src), false, 'config 不得再读 HERDR_* 环境变量');
});

test('退役 · magpie-route 默认 exec 被闸住：诚实拒绝，不起外部进程、不写 affinity', async () => {
  const res = await dispatchByRoute('页面截图', 'x', { session: 's-retired', mode: 'prompt', dir: path.join(ROOT, 'data', 'retired-probe') });
  assert.equal(res.dispatched, false);
  assert.equal(res.reason, HERDR_RETIRED);
  assert.equal(res.prompt_sent, false);
  assert.ok(res.note && res.note.length > 0, '必须给可读原因');
  assert.ok(Array.isArray(res.order) && res.order.length > 0, '排序结果照常回包（排了但没派）');
  await assert.rejects(() => listHerdrAgents(), /herdr-retired/);
});

test('退役 · 旧适配器与 pane 租约仍在仓内（M4 删除，不靠删文件装绿）', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'lib', 'herdr.mjs')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'core', 'pane-lease.mjs')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'core', 'test-herdr.mjs')), true);
});
