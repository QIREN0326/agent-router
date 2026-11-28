// OWNER: FACTORY
// 版本单源（Sprint 3）：prod 版本号只有一个真相源。
//
// 真相源 = 构建时 `git rev-parse --short HEAD` 写入的仓库根 VERSION 文件
// （一行短 hash；gitignored 构建产物，不入库——入库即与自身 commit 哈希
// 互为因果，只能是"构建时真相源"。缺文件属正常：跑一次构建或
// `node scripts/sync-version.mjs` 即生成；SEA 打包另可用环境变量注入）。
// 优先级：环境变量 ROUTER_EXE_HEAD > VERSION 文件 > 'unknown'。
// 引用方：web/router-status.mjs（/health 的 head/built_at）、
// bin/router-exe.mjs（CJS 内联同逻辑读同一文件）、
// scripts/router-prod-watchdog.ps1（同优先级读同一来源）。
// Sprint 7：unknown 时附带诊断字段（triedFiles/version_file：找过哪些路径），
// 只用于排障展示，不参与优先级判定。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [
  process.env.ROUTER_VERSION_FILE || null,
  path.join(HERE, '..', 'VERSION'),
].filter(Boolean);

function readVersionFile(file = null) {
  const files = file ? [file] : CANDIDATES;
  for (const f of files) {
    try {
      const first = fs.readFileSync(f, 'utf8').split(/\r?\n/)[0].trim();
      if (/^[0-9a-f]{7,40}$/i.test(first)) return { head: first.toLowerCase(), file: f };
    } catch { /* 缺文件就试下一个 */ }
  }
  return { head: null, file: null };
}

/** 解析构建 HEAD：env > VERSION 文件 > 'unknown'（与 watchdog ps1 同优先级）。
 *  Sprint 7：落到 unknown 时附带 triedFiles（本次找过哪些 VERSION 路径），
 *  纯诊断字段，不参与优先级判定。 */
export function resolveBuildHead({ versionFile = null } = {}) {
  const env = (process.env.ROUTER_EXE_HEAD || '').trim();
  if (env) return { head: env, source: 'env:ROUTER_EXE_HEAD' };
  const { head, file } = readVersionFile(versionFile);
  if (head) return { head, source: 'file:' + file };
  return { head: 'unknown', source: 'none', triedFiles: versionFile ? [versionFile] : [...CANDIDATES] };
}

/** 解析构建时间：env > VERSION 文件 mtime > 'unknown'。 */
export function resolveBuiltAt({ versionFile = null } = {}) {
  const env = (process.env.ROUTER_EXE_BUILT_AT || '').trim();
  if (env) return { builtAt: env, source: 'env:ROUTER_EXE_BUILT_AT' };
  const files = versionFile ? [versionFile] : CANDIDATES;
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      return { builtAt: new Date(st.mtimeMs).toISOString(), source: 'file-mtime:' + f };
    } catch { /* 继续 */ }
  }
  return { builtAt: 'unknown', source: 'none' };
}

/** /health 与 version 共用的版本快照。
 *  Sprint 7：新增 version_file 诊断字段——命中文件时为该路径；
 *  unknown 时为找过的候选路径（分号拼接），便于排障"读了哪、缺了哪"。
 *  built_at 本就随快照返回（缺文件时为 'unknown'）。优先级判定不变。 */
export function versionSnapshot({ versionFile = null } = {}) {
  const h = resolveBuildHead({ versionFile });
  const used = h.source.startsWith('file:') ? h.source.slice(5) : null;
  const b = resolveBuiltAt({ versionFile: versionFile || used });
  return {
    head: h.head, head_source: h.source, built_at: b.builtAt, built_at_source: b.source,
    version_file: used || (h.triedFiles ? h.triedFiles.join(';') : null),
  };
}
