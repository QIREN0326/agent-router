// OWNER: FACTORY
// MAG-1 单测：order fallback / intent 命中 / 默认组 / tuple / affinity 粘 / fail 降级 / served / 禁 pane 字面量
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadConfig, resolveGroup, route, markWin, markFail,
  CONFIG_PATH, DEFAULT_STATE_DIR, FAILURE_DEMOTE_MS
} from '../core/magpie-route.mjs';

const doc = loadConfig();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mag1-'));

test('1 · config: 5 席 + 必需 groups + applied 默认', () => {
  assert.deepEqual(doc.seats, ['opencode', 'kilo', 'omp', 'cline', 'pi']);
  for (const g of ['agent-auto', 'agent-code', 'agent-page', 'agent-quick', 'agent-all']) {
    assert.ok(doc.groups[g], 'missing group ' + g);
  }
  assert.equal(doc.groups['agent-all'].routing, 'tuple');
  assert.equal(doc.applied.default, 'agent-auto');
  for (const [name, g] of Object.entries(doc.groups)) {
    if (g.routing !== 'order') continue;
    for (const m of g.members) assert.ok(doc.seats.includes(m), `${name} member ${m} 不是席位`);
  }
});

test('2 · intent 命中 rules → agent-code，order fallback 序正确', () => {
  const r = resolveGroup('帮我修复这个代码 bug', 'default');
  assert.equal(r.group, 'agent-code');
  assert.deepEqual(r.member_order, ['kilo', 'opencode', 'cline']);
  assert.equal(r.via, 'rule');
});

test('3 · intent 页面 → agent-page', () => {
  const r = resolveGroup('页面截图对比一下 UI', 'default');
  assert.equal(r.group, 'agent-page');
  assert.deepEqual(r.member_order, ['opencode', 'cline']);
});

test('4 · intent quick → agent-quick', () => {
  const r = resolveGroup('快速总结这段', 'default');
  assert.equal(r.group, 'agent-quick');
  assert.deepEqual(r.member_order, ['pi', 'omp']);
});

test('5 · 无 intent 命中 → applied 默认 agent-auto 全五席', () => {
  const r = resolveGroup('随便看看', 'default');
  assert.equal(r.group, 'agent-auto');
  assert.deepEqual(r.member_order, ['kilo', 'opencode', 'omp', 'cline', 'pi']);
  assert.equal(r.via, 'default');
});

test('6 · 调用方 applied 映射（caller=page）', () => {
  const r = resolveGroup('写周报', 'page');
  assert.equal(r.group, 'agent-page');
  assert.equal(r.via, 'caller');
});

test('7 · tuple 组展开：无 intent → 首子组；intent 命中 → 对应子组', () => {
  const custom = JSON.parse(JSON.stringify(doc));
  custom.applied.probe = 'agent-all';
  const a = resolveGroup('', 'probe', { doc: custom });
  assert.equal(a.group, 'agent-code'); // tuple 首成员
  const b = resolveGroup('页面调整', 'probe', { doc: custom });
  assert.equal(b.group, 'agent-page');
});

test('8 · affinity 粘：同 session 赢席 → 下次首位', () => {
  const d = tmp();
  markWin('sess-1', 'agent-auto', 'pi', { dir: d });
  const r = route('', { session: 'sess-1', dir: d });
  assert.equal(r.group, 'agent-auto');
  assert.equal(r.member_order[0], 'pi');
  assert.equal(r.affinity.seat, 'pi');
});

test('9 · affinity 只在名单内生效（跨组不串）', () => {
  const d = tmp();
  markWin('sess-2', 'agent-code', 'kilo', { dir: d });
  const r = route('页面截图', { session: 'sess-2', dir: d });
  assert.equal(r.group, 'agent-page');
  assert.equal(r.member_order[0], 'opencode'); // kilo 不在本组 → 不粘
  assert.equal(r.affinity, null);
});

test('10 · fail 后下次降级；再赢一次恢复首选', () => {
  const d = tmp();
  markFail('kilo', { dir: d });
  const r1 = route('代码修复', { session: 's3', dir: d });
  assert.equal(r1.group, 'agent-code');
  assert.equal(r1.member_order[0], 'opencode');
  assert.equal(r1.member_order[r1.member_order.length - 1], 'kilo');
  markWin('s3', 'agent-code', 'kilo', { dir: d });
  const r2 = route('代码修复', { session: 's3', dir: d });
  assert.equal(r2.member_order[0], 'kilo');
});

test('11 · served 时间戳：win / fail 都更新', () => {
  const d = tmp();
  const t1 = Date.now();
  markWin('s4', 'agent-auto', 'omp', { dir: d, now: t1 });
  let served = JSON.parse(fs.readFileSync(path.join(d, 'served.json'), 'utf8'));
  assert.equal(served.omp, new Date(t1).toISOString());
  const t2 = t1 + 1000;
  markFail('omp', { dir: d, now: t2 });
  served = JSON.parse(fs.readFileSync(path.join(d, 'served.json'), 'utf8'));
  assert.equal(served.omp, new Date(t2).toISOString());
});

test('12 · 状态只写注入目录（临时），失败标记有 TTL', () => {
  const d = tmp();
  markWin('s5', 'agent-auto', 'cline', { dir: d });
  assert.ok(fs.existsSync(path.join(d, 'affinity.json')));
  assert.ok(fs.existsSync(path.join(d, 'served.json')));
  // 过期失败标记不再降级
  const d2 = tmp();
  const old = Date.now() - FAILURE_DEMOTE_MS - 1000;
  markFail('kilo', { dir: d2, now: old });
  const r = route('代码', { session: 's6', dir: d2 });
  assert.equal(r.member_order[0], 'kilo');
  assert.notEqual(DEFAULT_STATE_DIR, d);
});

test('13 · 配置/代码无 pane 标识字面量，且席位名来自配置', () => {
  const mod = fs.readFileSync(new URL('../core/magpie-route.mjs', import.meta.url), 'utf8');
  const cfg = fs.readFileSync(CONFIG_PATH, 'utf8');
  // 只禁「硬编码的 pane 取值」（如 w1:pXXX）或把 pane 值写进字符串字面量；
  // 运行期从 herdr agent list 动态解析的字段名（pane_id）本身允许出现（MAG-4 真派发需要）。
  const re = /w1:p[A-Za-z0-9]+|pane[_-]?id\s*[:=]\s*['"][^'"]+['"]/i;
  assert.equal(re.test(mod), false, 'module contains pane id literal');
  assert.equal(re.test(cfg), false, 'config contains pane id literal');
  assert.equal(JSON.parse(cfg).seats.length, 5);
});

test('14 · 端到端文字证明：同一 intent 连调两次，第二次首选=第一次赢席', () => {
  const d = tmp();
  const first = route('代码修复', { session: 'sess-e2e', dir: d });
  assert.equal(first.group, 'agent-code');
  const winner = first.member_order[0];           // 第一次按 order 的首选
  markWin('sess-e2e', first.group, winner, { dir: d });
  const second = route('代码修复', { session: 'sess-e2e', dir: d });
  assert.equal(second.member_order[0], winner);   // affinity 生效
});
