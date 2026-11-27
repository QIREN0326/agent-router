// Phase6 · 三个只读面板（隐藏嵌入位：A 面运营台 / C 面交付台 / B 面门户）
// 纯 HTML + fetch GET；无框架、无表单、无写请求。
const SHARED_CSS = `
  :root{color-scheme:dark;--bg:#0f1115;--card:#171a21;--line:#2a2f3a;--fg:#e6e6e6;--mut:#9aa4b2;--ok:#3fb950;--warn:#d29922;--bad:#f85149}
  *{box-sizing:border-box}body{margin:0;font:14px/1.5 ui-sans-serif,system-ui,Segoe UI,Arial;background:var(--bg);color:var(--fg)}
  header{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:baseline}
  header b{font-size:16px}header span{color:var(--mut);font-size:12px}
  main{padding:18px;display:grid;gap:14px}
  section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
  h2{margin:0 0 10px;font-size:14px;color:var(--mut);font-weight:600;letter-spacing:.04em;text-transform:uppercase}
  table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);font-size:13px}
  th{color:var(--mut);font-weight:500}
  .muted{color:var(--mut)}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}
  .card .n{font-size:28px;font-weight:700}.card .k{color:var(--mut);font-size:12px;margin-top:4px}
  code{background:#0b0d11;padding:1px 5px;border-radius:4px}
  input,button{background:#0b0d11;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 8px}
  button{cursor:pointer}button:hover{border-color:#3b4250}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  /* L31b: 派单进度条（按 ticket 维度；真值=ticket status/claim_state，不是 agent_status） */
  .bar{height:6px;background:#0b0d11;border-radius:4px;overflow:hidden;margin-top:4px;min-width:90px}
  .bar>i{display:block;height:100%;background:var(--ok)}.bar>i.warn{background:var(--warn)}.bar>i.bad{background:var(--bad)}
  tr[data-ticket]{cursor:pointer}
`;
const page = (title, body) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Router</title><style>${SHARED_CSS}</style></head>
<body><header><b>${title}</b><span>只读 · 本机 127.0.0.1</span></header><main>${body}</main></body></html>`;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderOps(data = {}) {
  const { groups = {}, lastRoutes = [], affinity = {} } = data;
  const groupRows = Object.entries(groups || {}).map(([name, g]) =>
    '<tr><td>' + esc(name) + '</td><td>' + esc(g.routing) + '</td><td>' + esc((g.members || []).join(' → ')) + '</td></tr>'
  ).join('') || '<tr><td colspan="3" class="muted">无 groups</td></tr>';
  const routeRows = (lastRoutes || []).map(r =>
    '<tr><td>' + esc(r.at) + '</td><td>' + esc(r.intent) + '</td><td>' + esc(r.group) + '</td><td>' + esc((r.order || []).join(' → ')) + '</td><td>' + (r.affinity_hit ? '是' : '否') + '</td></tr>'
  ).join('') || '<tr><td colspan="5" class="muted">暂无路由决策</td></tr>';
  const affRows = Object.entries((affinity && affinity.sessions) || {}).map(([s, v]) =>
    '<tr><td>' + esc(s) + '</td><td>' + esc(v.group) + '</td><td>' + esc(v.seat) + '</td></tr>'
  ).join('') || '<tr><td colspan="3" class="muted">无 affinity 记录</td></tr>';
  return page('Router 运营台', `
    <section data-panel="ops">
      <h2>熔断 / 守卫</h2>
      <div class="cards">
        <div class="card"><div class="n" id="ops-guards">–</div><div class="k">24h 守卫触发</div></div>
        <div class="card"><div class="n" id="ops-breaker">–</div><div class="k">熔断状态</div></div>
      </div>
    </section>
    <section data-panel="ops-tickets">
      <h2>任务板 · open tickets</h2>
      <table><thead><tr><th>ID</th><th>标题</th><th>Agent</th><th>状态</th></tr></thead><tbody id="ops-tickets"><tr><td colspan="4" class="muted">加载中…</td></tr></tbody></table>
    </section>
    <section data-panel="ops-events">
      <h2>事件流 · 最近 50</h2>
      <table><thead><tr><th>Seq</th><th>类型</th><th>Actor</th><th>时间</th></tr></thead><tbody id="ops-events"><tr><td colspan="4" class="muted">加载中…</td></tr></tbody></table>
    </section>
    <section data-panel="ops-progress">
      <h2>派单进度 · tickets（A 案：按 ticket 维度；POST /api/dispatch 回包无关联键，不追踪单次派发）</h2>
      <table><thead><tr><th>Ticket</th><th>标题</th><th>状态 / Claim</th><th>进度</th><th>Checkout / Execution Run</th><th>起止时间</th></tr></thead><tbody id="ops-progress"><tr><td colspan="6" class="muted">加载中…</td></tr></tbody></table>
      <div id="ops-progress-detail" class="row"><span class="muted">点任意行看时间线（GET /api/ticket，只读）</span></div>
    </section>
    <section data-panel="ops-groups">
      <h2>路由分组 · groups（真源=magpie providers.json）</h2>
      <table><thead><tr><th>组</th><th>routing</th><th>成员顺序</th></tr></thead><tbody id="ops-groups">${groupRows}</tbody></table>
    </section>
    <section data-panel="ops-routes">
      <h2>路由动态 · last_routes（内存环·最近 20）</h2>
      <table><thead><tr><th>时间</th><th>intent</th><th>组</th><th>order</th><th>affinity</th></tr></thead><tbody id="ops-routes">${routeRows}</tbody></table>
    </section>
    <section data-panel="ops-affinity">
      <h2>会话粘性 · affinity（~/.config/router/affinity.json·只读）</h2>
      <table><thead><tr><th>session</th><th>组</th><th>席位</th></tr></thead><tbody id="ops-affinity">${affRows}</tbody></table>
    </section>
    <script>
      const $ = id => document.getElementById(id);
      const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      async function load(){
        try{
          const r = await fetch('/api/ops', { method: 'GET' });
          const d = await r.json();
          $('ops-guards').textContent = d.guards_triggered ?? '–';
          $('ops-breaker').textContent = d.halted ? 'HALTED' : 'OK';
          $('ops-breaker').className = 'n ' + (d.halted ? 'bad' : 'ok');
          $('ops-tickets').innerHTML = (d.tickets||[]).map(t => '<tr><td>T'+esc(t.id)+'</td><td>'+esc(t.title)+'</td><td>'+esc(t.assignee)+'</td><td>'+esc(t.status)+'</td></tr>').join('') || '<tr><td colspan="4" class="muted">无 open ticket</td></tr>';
          $('ops-events').innerHTML = (d.events||[]).map(e => '<tr><td>'+esc(e.seq)+'</td><td>'+esc(e.event_type)+'</td><td>'+esc(e.actor)+'</td><td>'+esc(e.created_at)+'</td></tr>').join('') || '<tr><td colspan="4" class="muted">无事件</td></tr>';
          // L31b：前端投影进度条（真值=status/claim_state；agent_status 常态误报，故不采信）
          const proj = t => {
            const s = String(t.status || ''), c = String(t.claim_state || '');
            if (s === 'failed') return { pct: 100, tone: 'bad', label: 'failed' };
            if (s === 'done' || c === 'COMPLETED') return { pct: 100, tone: '', label: 'completed' };
            if (c === 'HANDED_OFF') return { pct: 80, tone: 'warn', label: 'handed_off' };
            if (s === 'in_progress' || c === 'CLAIMED') return { pct: 50, tone: '', label: 'running' };
            if (s === 'stalled' || c === 'STEALABLE') return { pct: 30, tone: 'warn', label: 'stalled' };
            return { pct: 10, tone: 'warn', label: 'queued' };
          };
          $('ops-progress').innerHTML = (d.tickets||[]).map(t => {
            const p = proj(t);
            return '<tr data-ticket="T'+esc(t.id)+'"><td><code>T'+esc(t.id)+'</code></td><td>'+esc(t.title)+'</td><td>'+esc(p.label)+' / '+esc(t.claim_state||'')+'</td>'
              + '<td><div class="bar"><i class="'+p.tone+'" style="width:'+p.pct+'%"></i></div><span class="muted">'+p.pct+'%</span></td>'
              + '<td><code>'+esc(t.checkout_run_id||'–')+'</code> / <code>'+esc(t.execution_run_id||'–')+'</code></td>'
              + '<td>'+esc(t.started_at||'–')+' → '+esc(t.finished_at||'–')+'</td></tr>';
          }).join('') || '<tr><td colspan="6" class="muted">无 open ticket</td></tr>';
        }catch(e){ document.querySelector('main').insertAdjacentHTML('beforeend','<section class="bad">加载失败：'+esc(e.message)+'</section>'); }
      }
      $('ops-progress').addEventListener('click', async e => {
        const tr = e.target.closest('tr[data-ticket]');
        if (!tr) return;
        const id = tr.dataset.ticket;
        try{
          const d2 = await (await fetch('/api/ticket?id=' + encodeURIComponent(id), { method: 'GET' })).json();
          const ev = (d2.events||[]).map(x => '<li><code>'+esc(x.event_type)+'</code> <span class="muted">'+esc(x.created_at)+'</span></li>').join('');
          const sp = (d2.spans||[]).map(x => '<li><code>'+esc(x.span_id)+'</code> '+esc(x.verdict)+' · '+esc(x.ms)+'ms</li>').join('');
          $('ops-progress-detail').innerHTML = '<b>'+esc(id)+'</b><div style="width:100%"><h3>Events</h3><ul>'+(ev||'<li class="muted">无</li>')+'</ul><h3>Spans</h3><ul>'+(sp||'<li class="muted">无</li>')+'</ul></div>';
        }catch(err){ $('ops-progress-detail').textContent = '加载失败：' + err.message; }
      });
      load();
    </script>`);
}

export function renderDelivery() {
  return page('Router 交付台', `
    <section data-panel="delivery-spans">
      <h2>Span 列表 · 最近 100</h2>
      <table><thead><tr><th>Span</th><th>Ticket</th><th>Agent</th><th>Verdict</th><th>耗时</th><th>深度</th></tr></thead><tbody id="delivery-spans"><tr><td colspan="6" class="muted">加载中…</td></tr></tbody></table>
    </section>
    <section data-panel="delivery-timeline">
      <h2>单 Ticket 时间线</h2>
      <div class="row"><input id="ticket-id" placeholder="如 T7" aria-label="ticket id"><button id="load-ticket">加载</button><span class="muted" id="timeline-note">events + spans 按 ticket 过滤</span></div>
      <div id="delivery-timeline"><p class="muted">输入 ticket 查看时间线</p></div>
    </section>
    <script>
      const $ = id => document.getElementById(id);
      const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      async function loadSpans(){
        try{
          const d = await (await fetch('/api/delivery', { method: 'GET' })).json();
          $('delivery-spans').innerHTML = (d.spans||[]).map(s => '<tr><td><code>'+esc(s.span_id)+'</code></td><td>'+esc(s.ticket)+'</td><td>'+esc(s.agent)+'</td><td class="'+(s.ok?'ok':'bad')+'">'+esc(s.verdict)+'</td><td>'+esc(s.ms)+'ms</td><td>'+esc(s.depth)+'</td></tr>').join('') || '<tr><td colspan="6" class="muted">无 span</td></tr>';
        }catch(e){ $('delivery-spans').innerHTML = '<tr><td colspan="6" class="bad">加载失败：'+esc(e.message)+'</td></tr>'; }
      }
      async function loadTicket(){
        const id = ($('ticket-id').value || '').trim();
        if(!id) return;
        try{
          const d = await (await fetch('/api/ticket?id=' + encodeURIComponent(id), { method: 'GET' })).json();
          const ev = (d.events||[]).map(e => '<li><code>'+esc(e.event_type)+'</code> <span class="muted">'+esc(e.created_at)+'</span></li>').join('');
          const sp = (d.spans||[]).map(s => '<li><code>'+esc(s.span_id)+'</code> '+esc(s.verdict)+' · '+esc(s.ms)+'ms · depth '+esc(s.depth)+'</li>').join('');
          $('delivery-timeline').innerHTML = '<h3>Events</h3><ul>'+(ev||'<li class="muted">无</li>')+'</ul><h3>Spans</h3><ul>'+(sp||'<li class="muted">无</li>')+'</ul>';
        }catch(e){ $('delivery-timeline').innerHTML = '<p class="bad">加载失败：'+esc(e.message)+'</p>'; }
      }
      $('load-ticket').addEventListener('click', loadTicket);
      loadSpans();
    </script>`);
}

export function renderPortal() {  return page('Router 门户', `
    <section data-panel="portal">
      <h2>系统摘要</h2>
      <div class="cards">
        <div class="card"><div class="n" id="portal-open">–</div><div class="k">Open tickets</div></div>
        <div class="card"><div class="n" id="portal-events">–</div><div class="k">24h 事件</div></div>
        <div class="card"><div class="n" id="portal-spans">–</div><div class="k">24h spans</div></div>
        <div class="card"><div class="n" id="portal-guards">–</div><div class="k">守卫触发</div></div>
      </div>
    </section>
    <script>
      async function load(){
        try{
          const d = await (await fetch('/', { method: 'GET' })).json();
          for (const [id,k] of [['portal-open','tickets_open'],['portal-events','events_24h'],['portal-spans','spans_24h'],['portal-guards','guards_triggered']]) document.getElementById(id).textContent = d[k] ?? '–';
        }catch(e){ document.querySelector('main').insertAdjacentHTML('beforeend','<section class="bad">加载失败</section>'); }
      }
      load();
    </script>`);
}

/** R5 · 设置页：每个成员一个「模型/路由档位」下拉；读 /api/settings，写 POST /api/settings。 */
export function renderSettings() {
  return page('Router 设置', `
    <section data-panel="settings">
      <h2>成员档位 · settings（每人一个下拉；保存即生效，失败给人话原因＋修复指引）</h2>
      <div class="row"><span class="muted" id="settings-backend">后端：加载中…</span><span class="muted" id="settings-updated"></span></div>
      <table><thead><tr><th>成员</th><th>模型 / 档位</th></tr></thead><tbody id="settings-seats"><tr><td colspan="2" class="muted">加载中…</td></tr></tbody></table>
      <div class="row"><button id="settings-save">保存设置</button><span id="settings-status" class="muted"></span></div>
      <p class="muted">档位来自本 fork 实际可执行列表（inherit / local-* / dispatch / direct）。修改只落在 router_settings（一次性 PG 或内存后端，本页会注明）。</p>
    </section>
    <script>
      const $ = id => document.getElementById(id);
      const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      let catalog = [];
      async function load(){
        try{
          const d = await (await fetch('/api/settings', { method: 'GET' })).json();
          catalog = d.catalog || [];
          $('settings-backend').textContent = '后端：' + (d.backend || 'memory') + (d.degraded_reason ? '（降级：' + d.degraded_reason + '）' : '');
          $('settings-updated').textContent = d.updated_at ? '最后保存 ' + d.updated_at + (d.updated_by ? ' · ' + d.updated_by : '') : '尚未保存过';
          const rows = Object.entries(d.seats || {}).map(([seat, cur]) =>
            '<tr><td>' + esc(seat) + '</td><td><select data-seat="' + esc(seat) + '">' +
            catalog.map(m => '<option value="' + esc(m) + '"' + (m === cur ? ' selected' : '') + '>' + esc(m) + '</option>').join('') +
            '</select></td></tr>').join('');
          $('settings-seats').innerHTML = rows || '<tr><td colspan="2" class="muted">没有成员（检查 agent-providers.json 的 seats）</td></tr>';
        }catch(e){ $('settings-seats').innerHTML = '<tr><td colspan="2" class="bad">加载失败：' + esc(e.message) + '</td></tr>'; }
      }
      async function save(){
        const seats = {};
        document.querySelectorAll('select[data-seat]').forEach(s => { seats[s.dataset.seat] = s.value; });
        $('settings-status').textContent = '保存中…'; $('settings-status').className = 'muted';
        try{
          const r = await fetch('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seats }) });
          const d = await r.json();
          if (!r.ok || d.ok === false) {
            const e = d.error || {};
            $('settings-status').className = 'bad';
            $('settings-status').textContent = (e.title || '保存失败') + '：' + (e.message || '') + (e.cause ? '（' + e.cause + '）' : '');
            if (Array.isArray(e.fix) && e.fix.length) {
              const ul = document.createElement('ul');
              for (const f of e.fix) { const li = document.createElement('li'); li.textContent = String(f); ul.appendChild(li); }
              $('settings-status').appendChild(ul);
            }
            return;
          }
          $('settings-status').className = 'ok';
          $('settings-status').textContent = '已保存（后端：' + (d.backend || 'memory') + '）';
          await load();
        }catch(e){ $('settings-status').className = 'bad'; $('settings-status').textContent = '保存失败：' + e.message; }
      }
      $('settings-save').addEventListener('click', save);
      load();
    </script>`);
}
