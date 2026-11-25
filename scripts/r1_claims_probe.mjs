// R1 · S0 并表活验（真 PG）：create → in_progress(CLAIMED) → done(COMPLETED)
import { BoardPg } from '../core/board-pg.mjs';

const url = process.env.ROUTER_PG_URL;
if (!url) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const board = new BoardPg({ connectionString: url });
const t = await board.createTask({ title: 'r1 claims probe', assignee: 'kilo', idempotency_key: 'r1:claims-probe' }, 'manager');
const t0 = await board.task(t.id);
const t1 = await board.updateTask(t.id, { status: 'in_progress' }, 'router');
const t2 = await board.updateTask(t.id, { status: 'done', result: 'r1-ok' }, 'router');
const ok = t0.claim_state === 'UNCLAIMED' && t1.claim_state === 'CLAIMED' && t2.claim_state === 'COMPLETED'
  && t2.display_status === 'completed' && t1.display_status === 'running';
console.log(JSON.stringify({ ok, id: t.id, states: [t0.claim_state, t1.claim_state, t2.claim_state], displays: [t0.display_status, t1.display_status, t2.display_status], checkout: t2.checkout_run_id }, null, 2));
process.exit(ok ? 0 : 1);
