// R1 · 应用三表 DDL 并做行数快照（连接串只从进程 env 取，不落盘）
import fs from 'node:fs';
const URL = process.env.ROUTER_PG_URL;
if (!URL) { console.error('NO_ROUTER_PG_URL'); process.exit(2); }
const pg = await import('pg');
const Client = pg.default?.Client || pg.Client;
const c = new Client({ connectionString: URL });
await c.connect();
const sql = fs.readFileSync(new globalThis.URL('./r1_schema.sql', import.meta.url), 'utf8');
await c.query(sql);
const t = await c.query("select tablename from pg_tables where schemaname='public' and tablename like 'router_%' order by 1");
const counts = {};
for (const row of t.rows) {
  const q = await c.query(`select count(*)::int n from ${row.tablename}`);
  counts[row.tablename] = q.rows[0].n;
}
console.log(JSON.stringify({ tables: t.rows.map(r => r.tablename), counts }, null, 2));
await c.end();
