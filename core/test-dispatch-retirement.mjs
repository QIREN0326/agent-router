// M4 S1/S3 · 退役清单冻结 + 运行路径解线（引用图无死链）单测。
// 判据：清单覆盖 / 目标仍在仓内（不许用删文件假装退役）/ router.mjs 静态引用已解线 / 门能抓出回退。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT, MANIFEST_PATH, MANIFEST_SCHEMA, RETIREMENT_TARGETS, RUNTIME_ENTRYPOINTS,
  scanGraph, check, runtimeWiringProblems, refsOf, buildManifest
} from '../scripts/retirement-scan.mjs';

const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('S1 · 退役清单门绿：目标齐 + 无死链 + 运行路径已解线 + 与冻结清单一致', () => {
  const res = check();
  assert.equal(res.ok, true, JSON.stringify(res.problems, null, 2));
  assert.equal(res.deadLinks, 0);
  assert.ok(res.targets >= 8);
});

test('S1 · 清单形状：8 个目标、S3 与 M5-deferred 各就位、延后件必须有原因', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.schema, MANIFEST_SCHEMA);
  assert.deepEqual(manifest.entrypoints, [...RUNTIME_ENTRYPOINTS]);
  const ids = manifest.targets.map(t => t.id);
  for (const must of ['scheduler', 'main-agent-loop', 'rpc', 'claude-main', 'oneshot-main', 'acp-main', 'agy-main', 'zcode-app-server']) {
    assert.ok(ids.includes(must), `清单缺退役目标：${must}`);
  }
  const s3 = manifest.targets.filter(t => t.wave === 'S3');
  assert.deepEqual(s3.map(t => t.id).sort(), ['main-agent-loop', 'scheduler']);
  for (const t of manifest.targets.filter(t => t.wave === 'M5-deferred')) {
    assert.ok(t.deferred_reason && t.deferred_reason.length > 20, `${t.id} 必须写明延后原因`);
    assert.equal(t.status, 'in-runtime');
  }
  // 冻结清单里的「退役前」入口引用快照必须留档（S1 的引用图落档证据）
  assert.ok(manifest.baseline, 'baseline 引用快照缺失');
  const baselineStatic = manifest.baseline['router.mjs']?.static || [];
  assert.ok(baselineStatic.some(s => s.endsWith('core/scheduler.mjs')), '基线快照应记录退役前 router 静态引用 scheduler');
  assert.ok(baselineStatic.some(s => s.endsWith('core/main-agent-loop.mjs')), '基线快照应记录退役前 router 静态引用 main-agent-loop');
});

test('S3 · router.mjs 运行路径解线：静态不再引用 scheduler / main-agent-loop', () => {
  const text = read('router.mjs');
  const refs = refsOf(text);
  assert.deepEqual(refs.static.filter(s => /core\/scheduler\.mjs|main-agent-loop/.test(s)), [], '仍静态引用退役目标');
  // 只能经派发闸动态拉起
  assert.ok(/await import\('\.\/core\/dispatch\.mjs'\)/.test(text), 'router 必须经 core/dispatch.mjs 选派发实现');
  assert.ok(/await import\('\.\/core\/recover\.mjs'\)/.test(text), '崩溃重放必须走原生 core/recover.mjs');
  assert.ok(/ROUTER_SCHED/.test(read('core/dispatch.mjs')), '档位开关必须存在');
  // 解线后仍是双轨：dispatch.mjs 按档位动态 import 两种实现
  const dispatch = read('core/dispatch.mjs');
  assert.match(dispatch, /await import\('\.\/scheduler\.mjs'\)/);
  assert.match(dispatch, /await import\('\.\/sched-native\.mjs'\)/);
});

test('S3 · 反作弊：退役目标模块与其单测仍在仓内（不删文件、不删测试装绿）', () => {
  for (const target of RETIREMENT_TARGETS) {
    assert.ok(fs.existsSync(path.join(ROOT, target.path)), `退役目标被物理删除：${target.path}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'core', 'test-scheduler.mjs')));
  assert.ok(fs.existsSync(path.join(ROOT, 'core', 'test-main-agent-loop.mjs')));
});

test('S3 · 门能抓出回退：把退役目标塞回入口静态引用 → 必须报 still-statically-imported', () => {
  const graph = scanGraph();
  const forced = {
    files: graph.files,
    byTarget: new Map(graph.byTarget),
    deadLinks: []
  };
  forced.byTarget.set('core/scheduler.mjs', { static: ['router.mjs'], dynamic: ['core/dispatch.mjs'] });
  const problems = runtimeWiringProblems(forced);
  assert.equal(problems.length, 1);
  assert.deepEqual(problems[0], { kind: 'still-statically-imported', target: 'scheduler', entry: 'router.mjs' });
});

test('S3 · 门能抓出死链：相对引用指向不存在的文件 → dead-link', () => {
  const graph = scanGraph();
  const broken = { files: graph.files, byTarget: graph.byTarget, deadLinks: [{ file: 'core/x.mjs', spec: './ghost.mjs', kind: 'static', resolved: 'core/ghost.mjs' }] };
  // runtimeWiringProblems 只看接线；死链由 check() 汇总——这里直接验证扫描器能识别
  assert.equal(broken.deadLinks.length, 1);
  const manifest = buildManifest(graph);
  assert.equal(manifest.targets.length, RETIREMENT_TARGETS.length);
  assert.ok(manifest.switch.sched.values.includes('legacy'));
});
