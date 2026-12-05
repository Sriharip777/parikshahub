import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { logger } from './logger';

export type Db = NodePgDatabase<Record<string, unknown>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const MIGRATION_LOCK = 724_001; // advisory lock id, any constant

/** Create the service's own database if it does not exist yet. */
async function ensureDatabase(url: string): Promise<void> {
  const u = new URL(url);
  const name = u.pathname.slice(1);
  u.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '')}"`).catch(() => undefined);
  } finally {
    await admin.end();
  }
}

/**
 * Connect and apply migrations. Several replicas of the same service may
 * start together, so migrations run under a Postgres advisory lock.
 */
export async function connectDb(url: string, migrationsFolder: string, poolSize = 10): Promise<{ pool: pg.Pool; db: Db }> {
  for (let attempt = 1; ; attempt++) {
    try {
      await ensureDatabase(url);
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      logger.warn({ attempt }, 'database not ready, retrying');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const pool = new pg.Pool({ connectionString: url, max: poolSize });
  pool.on('error', (err) => logger.error({ err: String(err) }, 'pg pool error'));
  const db = drizzle(pool);
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => undefined);
    client.release();
  }
  return { pool, db };
}
