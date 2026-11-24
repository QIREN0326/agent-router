// B-P0a · pane 级租约 + 单写者审计
//
// 目的：把「同一 pane 同一时间只许一个 holder」从 ticket 级（board-pg 的 lease）
// 下沉到 pane 级；跨进程用独占创建的文件锁（open 'wx'）+ TTL + PID 活性双重过期。
// 本模块只管 pane 粒度，不读写任务板；ticket 级 lease 仍由 board-pg 负责。
//
// 目录：ROUTER_PANE_LOCK_DIR（默认 <tmp>/agent-router/pane-locks）
// 审计：ROUTER_PANE_AUDIT_FILE（默认 <lockDir>/pane-lease-audit.jsonl）
// 占用标记：<lockDir>/<pane>.occupant.json（他方声明用；Router 只读不写）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TTL_MS = 15 * 60 * 1000;

export function lockDir(env = process.env) {
  return env.ROUTER_PANE_LOCK_DIR || path.join(os.tmpdir(), 'agent-router', 'pane-locks');
}

export function auditFile(env = process.env) {
  return env.ROUTER_PANE_AUDIT_FILE || path.join(lockDir(env), 'pane-lease-audit.jsonl');
}

const safe = value => String(value ?? '').replace(/[^\w.-]+/g, '_') || 'unknown';

export function leasePath(paneId, env = process.env) {
  return path.join(lockDir(env), `${safe(paneId)}.lease.json`);
}

export function occupantPath(paneId, env = process.env) {
  return path.join(lockDir(env), `${safe(paneId)}.occupant.json`);
}

/** PID 是否还活着；用于回收崩溃进程留下的租约（Windows 上 process.kill(pid,0) 同样可用） */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 追加一行审计；失败不影响主流程（与 policy-gate 同纪律） */
export function appendAudit(entry, env = process.env) {
  try {
    const file = auditFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
    return true;
  } catch {
    return false;
  }
}

const isStale = (doc, now) => !doc || !doc.expiresAt || Date.parse(doc.expiresAt) <= now || !pidAlive(doc.pid);

/**
 * 取 pane 租约。
 * 返回 { ok:true, lease } 或 { ok:false, reason:'held'|'io', holder?, error? }。
 * 过期/死进程的租约会被回收后重试一次。
 */
export function acquirePaneLease({
  paneId,
  owner = 'router',
  ticket = null,
  ttlMs = DEFAULT_TTL_MS,
  env = process.env,
  now = Date.now(),
  pid = process.pid
} = {}) {
  if (!paneId) return { ok: false, reason: 'no-pane', error: 'paneId 为空' };
  const dir = lockDir(env);
  const file = leasePath(paneId, env);
  const doc = {
    paneId,
    owner,
    ticket,
    pid,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS)).toISOString()
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, reason: 'io', error: `无法创建锁目录：${e.message}` };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(doc));
      } finally {
        fs.closeSync(fd);
      }
      appendAudit({ event: 'lease:acquired', paneId, owner, ticket, pid, expiresAt: doc.expiresAt }, env);
      return { ok: true, lease: { ...doc, file } };
    } catch (e) {
      if (e?.code !== 'EEXIST') {
        appendAudit({ event: 'lease:error', paneId, owner, ticket, error: e?.message || String(e) }, env);
        return { ok: false, reason: 'io', error: `取租约失败：${e?.message || e}` };
      }
      const holder = readJson(file);
      if (isStale(holder, now)) {
        // 过期或持有进程已死：回收后重试一次
        try {
          fs.unlinkSync(file);
        } catch { /* 已被他方回收 */ }
        appendAudit({ event: 'lease:reclaimed', paneId, owner, ticket, holder }, env);
        continue;
      }
      appendAudit({ event: 'lease:rejected', paneId, owner, ticket, holder }, env);
      return { ok: false, reason: 'held', holder, error: `pane ${paneId} 已被 ${holder?.owner || '?'} 租用（ticket=${holder?.ticket || '?'}，过期 ${holder?.expiresAt || '?'}）` };
    }
  }
  return { ok: false, reason: 'held', error: `pane ${paneId} 租约竞争失败` };
}

/** 只释放自己持有的租约（owner + pid + ticket 全匹配） */
export function releasePaneLease(lease, env = process.env) {
  if (!lease?.file) return false;
  const cur = readJson(lease.file);
  const mine = cur && cur.owner === lease.owner && Number(cur.pid) === Number(lease.pid) && (cur.ticket ?? null) === (lease.ticket ?? null);
  if (!mine) return false;
  try {
    fs.unlinkSync(lease.file);
    appendAudit({ event: 'lease:released', paneId: lease.paneId, owner: lease.owner, ticket: lease.ticket, pid: lease.pid }, env);
    return true;
  } catch {
    return false;
  }
}

/** 读他方占用标记（约定文件；Router 不写，供 Alma/人显式声明） */
export function readOccupant(paneId, env = process.env) {
  return readJson(occupantPath(paneId, env));
}

/** 写占用标记（测试/运维用；Router 运行路径不调用） */
export function writeOccupant(paneId, { owner = 'human', note = '' } = {}, env = process.env) {
  const file = occupantPath(paneId, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ paneId, owner, note, pid: process.pid, since: new Date().toISOString() }));
  appendAudit({ event: 'occupant:set', paneId, owner, note }, env);
  return file;
}

export function clearOccupant(paneId, env = process.env) {
  try {
    fs.unlinkSync(occupantPath(paneId, env));
    appendAudit({ event: 'occupant:cleared', paneId }, env);
    return true;
  } catch {
    return false;
  }
}

/** 当前租约（诊断/测试） */
export function readPaneLease(paneId, env = process.env) {
  return readJson(leasePath(paneId, env));
}
