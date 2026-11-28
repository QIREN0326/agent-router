#!/usr/bin/env node
// OWNER: FACTORY
// Sprint 3：把当前 git HEAD 写入仓库根 VERSION（版本单源，构建产物，不入库）。
// 用法：node scripts/sync-version.mjs [--check]
//   默认：git rev-parse --short HEAD > VERSION（幂等，已对齐则不写盘）
//   --check：构建前置门（CI门，只校验不写盘）。VERSION 与 HEAD 对齐则 exit 0，
//     缺文件/漂移一律 exit 1，且报错自带重建命令（复制即修复）。
// SEA/构建流水线在打包前跑一次本脚本，或直接注入 ROUTER_EXE_HEAD（优先级更高）。
// 注意顺序：先提交代码、最后生成 VERSION（VERSION 入库会与其所在 commit 哈希
// 互为因果、永远差一拍，故保持 gitignored；--check 以"文件内容 == 当前 HEAD"为准）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILE = process.env.ROUTER_VERSION_FILE || path.join(ROOT, 'VERSION');
const checkOnly = process.argv.includes('--check');

function gitHead() {
  const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{7,40}$/i.test(head)) throw new Error('git HEAD 非法: ' + head);
  return head.toLowerCase();
}

function readVersion() {
  try {
    return fs.readFileSync(FILE, 'utf8').split(/\r?\n/)[0].trim().toLowerCase();
  } catch { return null; }
}

const head = gitHead();
const cur = readVersion();
if (cur === head) {
  console.log('VERSION aligned: ' + head + ' (' + FILE + ')');
  process.exit(0);
}
if (checkOnly) {
  // Sprint 7 构建前置门：缺文件/漂移一律 exit 1；报错必须含重建命令（CI 可复制修复）。
  // 重建命令尊重 ROUTER_VERSION_FILE（与本脚本同一解析，门与写同源）。
  const why = cur ? 'drift' : 'missing';
  console.error('VERSION ' + why + ': file=' + (cur || '(missing)') + ' HEAD=' + head + ' (' + FILE + ')');
  console.error('重建: node scripts/sync-version.mjs   # 保持 ROUTER_VERSION_FILE 与验门时一致；或 SEA 打包时注入 ROUTER_EXE_HEAD=' + head);
  process.exit(1);
}
fs.writeFileSync(FILE, head + '\n', 'utf8');
console.log('VERSION synced: ' + (cur || '(missing)') + ' -> ' + head + ' (' + FILE + ')');
