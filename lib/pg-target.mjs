// OWNER: FACTORY
// Sprint 8: PG 目标单源 —— JS/PS 同优先级同词汇。
// 优先级（显式 > 连接串解析 > 内置默认）：
//   explicit（-PgHost/-PgPort 参数 或 PGHOST/PGPORT 系 env 任一覆盖）
//   > pg-url（ROUTER_PG_URL / DATABASE_URL 解析 host/port）
//   > default（127.0.0.1:5434，沿用线上现状）
// source 词汇三选一：'explicit' | 'pg-url' | 'default'（与 watchdog -ShowConfig / 日志括号内一致）。
// 默认端口：显式/default=5434；pg-url 缺端口时=5432（postgres 缺省）。
export const DEFAULT_PG_HOST = '127.0.0.1';
export const DEFAULT_PG_PORT = 5434;
export const PG_URL_DEFAULT_PORT = 5432;

/** 从 postgres://[user[:pass]@]host[:port][/db...] 解析 host/port；失败返回 null。 */
export function parsePgUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const m = url.trim().match(/:\/\/(?:[^@/]*@)?([^:/\s]+)(?::(\d+))?/);
  if (!m) return null;
  const host = m[1];
  if (!host) return null;
  const port = m[2] ? Number(m[2]) : PG_URL_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * 解析 PG 探测/连接目标。
 * @param {object} opts
 * @param {string} [opts.connectionString] 缺省读 ROUTER_PG_URL / DATABASE_URL
 * @param {string} [opts.explicitHost] 已解决的显式 host（参数或 env，已按 param > env 选出）
 * @param {number|string} [opts.explicitPort] 已解决的显式 port（参数或 env，已按 param > env 选出）
 * @param {string} [opts.defaultHost]
 * @param {number} [opts.defaultPort]
 * @returns {{host:string,port:number,source:'explicit'|'pg-url'|'default'}}
 */
export function resolvePgTarget({
  connectionString = process.env.ROUTER_PG_URL || process.env.DATABASE_URL || '',
  explicitHost = '',
  explicitPort = 0,
  defaultHost = DEFAULT_PG_HOST,
  defaultPort = DEFAULT_PG_PORT,
} = {}) {
  const eHost = String(explicitHost || '').trim();
  const ePort = Number(explicitPort || 0);
  const hasExplicit = eHost !== '' || (Number.isInteger(ePort) && ePort >= 1 && ePort <= 65535);
  if (hasExplicit) {
    return {
      host: eHost !== '' ? eHost : defaultHost,
      port: (Number.isInteger(ePort) && ePort >= 1 && ePort <= 65535) ? ePort : defaultPort,
      source: 'explicit',
    };
  }
  const parsed = parsePgUrl(connectionString);
  if (parsed) return { host: parsed.host, port: parsed.port, source: 'pg-url' };
  return { host: defaultHost, port: defaultPort, source: 'default' };
}

/** env 快捷：显式层按 param > env 选出（调用方传入 param，未传则只看 env）。 */
export function resolvePgTargetFromEnv({ paramHost = '', paramPort = 0 } = {}) {
  const envHost = (process.env.PGHOST || process.env.ROUTER_PG_HOST || process.env.PG_HOST || '').trim();
  const envPortRaw = (process.env.PGPORT || process.env.ROUTER_PG_PORT || process.env.PG_PORT || '').trim();
  const envPort = Number(envPortRaw || 0);
  const pHost = String(paramHost || '').trim();
  const pPort = Number(paramPort || 0);
  const okPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;
  const explicitHost = pHost !== '' ? pHost : envHost;
  const explicitPort = okPort(pPort) ? pPort : (okPort(envPort) ? envPort : 0);
  return resolvePgTarget({ explicitHost, explicitPort });
}
