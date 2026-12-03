import pg from 'pg';

let pool = null;
export function initDb(url) {
  if (!url) { console.warn('[db] no DATABASE_URL - running in memory mode'); return null; }
  pool = new pg.Pool({
    connectionString: url,
    max: +(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
    ssl: { rejectUnauthorized: false }
  });
  pool.on('error', (e) => console.error('[db] pool error', e.message));
  return pool;
}
export async function q(text, params) {
  if (!pool) return null;
  try { return await pool.query(text, params); }
  catch (e) { console.error('[db]', e.message); return null; }
}
export async function migrate() {
  const fs = await import('node:fs');
  const dir = new URL('../migrations/', import.meta.url).pathname;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    const res = await q(fs.readFileSync(dir + f, 'utf8'), []);
    console.log('[migrate]', f, res ? 'ok' : 'skipped (no db)');
  }
}
