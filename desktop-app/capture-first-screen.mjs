#!/usr/bin/env node
// 桌面壳首屏取证（AC-S1 自查版）：冷启动壳 → 截首屏 → 点"演示" → 截 → 点"拓扑" → 截。
//
// 只读：不改 prod、不重启 3931。后端用仓库自带的只读 serve（随机端口），
// 走的是仓库里刚改的那份 web/router-status.mjs，因此验的是"改完之后的壳"。
//
// 用法：
//   node desktop-app/capture-first-screen.mjs --out <目录> [--exe <exe路径>] [--keep]
//
// 机制：壳以 ROUTER_DESKTOP_DEBUG_PORT 启动 → WebView2 暴露 CDP → 用 CDP
// 精确定位左轨入口并派发真实鼠标事件（和用户点的一样），截图走 Win32 前台截屏。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalServer } from './serve-local.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT_DIR = path.resolve(argOf('--out', path.join(REPO, 'work', 'first-screen')));
const EXE = argOf('--exe', path.join(HERE, 'dist', 'router-board-desktop.exe'));
const CDP_PORT = Number(argOf('--cdp-port', '9333'));
const KEEP = argv.includes('--keep');
const PYTHON = path.join(HERE, '.venv', 'Scripts', 'python.exe');
const TITLE_MAIN = 'Agent Router · 协作大盘';
const TITLE_SECONDARY = '次级视图';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- CDP 客户端 ---------------- */
async function cdpTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = await res.json();
  return list.filter(t => t.type === 'page');
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', e => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`JS 异常：${JSON.stringify(r.exceptionDetails)}`);
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

/* ---------------- Win32 截图 ---------------- */
function capture(outFile, titles) {
  const ps = path.join(HERE, 'capture-window.ps1');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Out', outFile];
  for (const t of titles) args.push('-Titles', t);
  const stdout = execFileSync('powershell.exe', args, { encoding: 'utf8' });
  return stdout.trim();
}

/* ---------------- 主流程 ---------------- */
async function waitForTarget(port, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await cdpTargets(port);
      const hit = targets.find(predicate);
      if (hit) return hit;
    } catch { /* CDP 还没起来 */ }
    await sleep(200);
  }
  return null;
}

async function clickLink(cdp, path) {
  const rect = await cdp.eval(`(() => {
    const a = document.querySelector('a[data-shell-secondary="${path}"]');
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: a.textContent.trim() };
  })()`);
  if (!rect) throw new Error(`左轨找不到入口：${path}`);
  const common = { x: rect.x, y: rect.y, button: 'left', clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...common, buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common, buttons: 0 });
  return rect;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-shell-capture-'));
  const logFile = path.join(logDir, 'app.log');
  const evidence = { out_dir: OUT_DIR, cdp_port: CDP_PORT };

  const local = await startLocalServer({ port: 0 });
  evidence.backend = local.url;
  let shell = null;
  let mainCdp = null;

  try {
    const env = {
      ...process.env,
      ROUTER_BOARD_URL: local.url,
      ROUTER_DESKTOP_LOG: logFile,
      ROUTER_DESKTOP_DEBUG_PORT: String(CDP_PORT),
      PYTHONIOENCODING: 'utf-8',
    };
    const launchedAt = Date.now();
    shell = fs.existsSync(EXE)
      ? spawn(EXE, [], { env, cwd: REPO, stdio: 'ignore', detached: false })
      : spawn(PYTHON, [path.join(HERE, 'app.py')], { env, cwd: REPO, stdio: 'ignore' });
    evidence.shell = fs.existsSync(EXE) ? EXE : `python ${path.join(HERE, 'app.py')}`;

    const target = await waitForTarget(CDP_PORT, t => t.url.includes('/router-board'));
    if (!target) throw new Error('CDP 没找到大盘页面（壳可能没起来）');
    evidence.cdp_target = target.url;

    mainCdp = await new Cdp(target.webSocketDebuggerUrl).open();
    await mainCdp.send('Runtime.enable');
    await mainCdp.send('Page.enable');

    // AC-1：三栏同屏才算稳定
    const readyAt = await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const ok = await mainCdp.eval(`(() => {
          const q = s => document.querySelector(s);
          return Boolean(q('#rb-cards') && q('#rb-main') && q('#rb-tracks') && q('#rb-axis'));
        })()`);
        if (ok) return Date.now();
        await sleep(100);
      }
      return null;
    })();
    if (!readyAt) throw new Error('三栏流图 15s 内没就位');
    evidence.cold_start_ms = readyAt - launchedAt;
    evidence.first_screen_url = await mainCdp.eval('location.pathname');
    evidence.first_screen_regions = await mainCdp.eval(`(() => {
      const r = s => { const el = document.querySelector(s); if (!el) return null;
        const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height) }; };
      return { left: r('.rb-left'), center: r('.rb-center'), right: r('.rb-right'), tracks: r('#rb-tracks') };
    })()`);

    // 首屏截图：主窗口整窗（含标题栏），此刻主窗口在前台
    evidence.shots = [];
    const firstOut = path.join(OUT_DIR, 'first-screen.png');
    evidence.shots.push({ file: firstOut, note: '冷启动首屏', log: capture(firstOut, [TITLE_MAIN]) });

    // 点"演示" → 壳开次级窗口，主视图必须原地不动
    const demoRect = await clickLink(mainCdp, '/');
    const demoTarget = await waitForTarget(CDP_PORT, t => !t.url.includes('/router-board'), 15000);
    await sleep(900);
    evidence.after_demo = {
      clicked: demoRect,
      secondary_target: demoTarget?.url ?? null,
      secondary_title_visible: demoTarget ? (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then(r => r.json())).length > 1 : false,
      main_view_url: await mainCdp.eval('location.pathname'),
      main_view_intact: await mainCdp.eval(`(() => {
        const q = s => document.querySelector(s);
        return Boolean(q('#rb-cards') && q('#rb-main') && q('#rb-tracks'));
      })()`),
    };
    const demoOut = path.join(OUT_DIR, 'nav-demo.png');
    evidence.shots.push({ file: demoOut, note: '点"演示"后（主视图须仍在原位）', log: capture(demoOut, [TITLE_MAIN, TITLE_SECONDARY]) });

    // 点"拓扑" → 同上
    const flowRect = await clickLink(mainCdp, '/flow');
    const flowTarget = await waitForTarget(CDP_PORT, t => t.url.includes('/flow'), 15000);
    await sleep(900);
    evidence.after_flow = {
      clicked: flowRect,
      secondary_target: flowTarget?.url ?? null,
      main_view_url: await mainCdp.eval('location.pathname'),
      main_view_intact: await mainCdp.eval(`(() => {
        const q = s => document.querySelector(s);
        return Boolean(q('#rb-cards') && q('#rb-main') && q('#rb-tracks'));
      })()`),
    };
    const flowOut = path.join(OUT_DIR, 'nav-flow.png');
    evidence.shots.push({ file: flowOut, note: '点"拓扑"后（主视图须仍在原位）', log: capture(flowOut, [TITLE_MAIN, TITLE_SECONDARY]) });

    evidence.pass = evidence.cold_start_ms <= 5000
      && evidence.first_screen_url === '/router-board'
      && evidence.after_demo.main_view_url === '/router-board'
      && evidence.after_demo.main_view_intact === true
      && evidence.after_flow.main_view_url === '/router-board'
      && evidence.after_flow.main_view_intact === true
      && Boolean(evidence.after_demo.secondary_target)
      && Boolean(evidence.after_flow.secondary_target);
  } finally {
    if (mainCdp) mainCdp.close();
    if (shell && !KEEP) { try { shell.kill(); } catch { /* ignore */ } }
    try { await local.close(); } catch { /* ignore */ } }
    if (fs.existsSync(logFile)) {
      evidence.shell_log = fs.readFileSync(logFile, 'utf8');
    }
    fs.writeFileSync(path.join(OUT_DIR, 'evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');
  }

  console.log(JSON.stringify({ ...evidence, shell_log: undefined }, null, 2));
  process.exit(evidence.pass ? 0 : 1);
}

main().catch(error => {
  console.error('capture 失败：', error);
  process.exit(1);
});
