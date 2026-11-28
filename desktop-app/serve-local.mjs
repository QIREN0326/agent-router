#!/usr/bin/env node
// 桌面壳的"自带 serve"：直接复用仓库的只读状态服务 web/router-status.mjs。
// 默认随机本机端口（0），启动后打印 READY <port> 给父进程；不碰 3931，不写任何接口。
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

export async function startLocalServer({ port = 0 } = {}) {
  const { createStatusServer } = await import(pathToFileURL(path.join(REPO_ROOT, 'web', 'router-status.mjs')).href);
  const server = createStatusServer({ port });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/router-board`,
    close: () => new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
  };
}

/** GET 一个地址并返回 {status, body}，供单测断言静态面与 API。 */
export function get(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.ROUTER_DESKTOP_PORT || 0);
  const local = await startLocalServer({ port });
  console.log(`READY ${local.port}`);
  console.log(`local board: ${local.url}`);
  const stop = async () => {
    try { await local.close(); } finally { process.exit(0); }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
