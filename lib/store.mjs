// Atomic JSON store shared by all board-server instances.
// Writers across processes serialize on a temp-file + rename with retry
// (rename over an open file briefly fails on Windows).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function emptyBoard() {
  return { seq: { task: 0, msg: 0 }, tasks: [], messages: [] };
}

function readBoard(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return emptyBoard();
    throw e;
  }
}

function writeBoard(file, data) {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  );
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  let lastErr;
  for (let i = 0; i < 20; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr;
}

/** Read-modify-write under cross-process rename lock. fn(board) mutates the board in place; its return value is ignored. */
export function mutate(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      // 单次原子写：避免 open 后、写 pid 前的空窗口被他人误判为残留锁
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      let stale = false;
      try {
        const raw = fs.readFileSync(lock, 'utf8').trim();
        const owner = Number(raw);
        if (!Number.isInteger(owner) || owner <= 0) {
          // 空/损坏：只有文件足够旧才当残留（防止删掉刚创建、尚未写完的锁）
          stale = Date.now() - fs.statSync(lock).mtimeMs > 2000;
        } else {
          try { process.kill(owner, 0); }
          // EPERM = 进程仍存活（只是无权限发信号），绝不能当残留删锁
          catch (err) { if (err.code === 'ESRCH') stale = true; }
        }
      } catch {}
      if (stale) { try { fs.unlinkSync(lock); } catch {} continue; }
      if (Date.now() - started > 10000) throw new Error('任务板正忙，请稍后重试');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
  for (let attempt = 0; ; attempt++) {
    const board = readBoard(file);
    const before = JSON.stringify(board);
    fn(board);
    const after = JSON.stringify(board);
    if (after === before) return board;
    try {
      writeBoard(file, board);
      return board;
    } catch (e) {
      if (attempt >= 10) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
    }
  }
  } finally { try { fs.unlinkSync(lock); } catch {} }
}

export function read(file) {
  return readBoard(file);
}
