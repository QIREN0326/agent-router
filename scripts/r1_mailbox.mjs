// R1 · mailbox 落库 + 三页只读嗅探（PG 连接串只从进程 env 取）
import { BoardPg } from '../core/board-pg.mjs';

const url = process.env.ROUTER_PG_URL;
if (!url) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const board = new BoardPg({ connectionString: url });

const ticket = await board.createTask({ title: 'r1 mailbox host', assignee: 'opencode', idempotency_key: 'r1:mailbox-host' }, 'manager');
const outbound = await board.sendMessage({ from: 'manager', to: 'opencode', content: 'r1 mailbox ping', task_id: ticket.id, severity: 'minor' });
const inbox1 = await board.inbox('opencode');
const hit1 = inbox1.find(m => m.content === 'r1 mailbox ping' && m.from === 'manager');
const reply = await board.sendMessage({ from: 'opencode', to: 'manager', content: 'r1 mailbox pong', task_id: ticket.id, severity: 'major' });
const inbox2 = await board.inbox('manager');
const hit2 = inbox2.find(m => m.content === 'r1 mailbox pong' && m.from === 'opencode');
const ev = await board.appendEvent(ticket.id, 'r1:mailbox', 'manager', { msg: outbound.id, reply: reply.id });

// 直查库确认落盘（不经过 board API）
const db = await (await import('../core/board-pg.mjs')).createPgClient(url);
const rows = await db.query('SELECT id, from_agent, to_agent, severity, content, read FROM router_messages WHERE content LIKE $1 ORDER BY id', ['r1 mailbox%']);
const eventRows = await db.query("SELECT count(*)::int n FROM router_task_events WHERE event_type='r1:mailbox'");
await db.end();

const result = {
  ok: !!hit1 && !!hit2 && rows.rows.length >= 2 && ev.acked === true,
  ticket: ticket.id,
  outbound: { id: outbound.id, read: outbound.read },
  reply: { id: reply.id, severity: reply.severity },
  inboxOpencode: !!hit1,
  inboxManager: !!hit2,
  dbRows: rows.rows,
  eventAcked: ev.acked,
  eventSeq: ev.seq,
  eventRows: eventRows.rows[0].n
};
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
