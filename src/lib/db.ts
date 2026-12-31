import { Pool, type PoolClient } from 'pg';
import { env } from '../config/env';
import { logger } from './logger';

/**
 * A single shared connection pool for the whole process. Postgres is the source
 * of truth, so everything that touches it goes through this pool.
 */
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.PG_POOL_MAX,
  // Fail a checkout quickly rather than hanging if the DB is unreachable.
  connectionTimeoutMillis: 5000,
});

// An idle client can error out from the server side (e.g. the DB restarts or
// drops the connection). Without this listener, pg emits an 'error' event with
// no handler and Node crashes the whole process. We log and let the pool
// replace the connection on the next query instead.
pool.on('error', (err) => {
  logger.error({ err }, 'idle postgres client error (pool will recover)');
});

/** Lightweight liveness probe used by /health. */
export async function pingDb(): Promise<void> {
  await pool.query('SELECT 1');
}

/** Run `fn` in a transaction: commit if it resolves, roll back if it throws. */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let rollbackError: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => {
      rollbackError = e;
    });
    throw err;
  } finally {
    // Passing an error discards the connection instead of reusing it mid-transaction.
    client.release(rollbackError);
  }
}

export async function closeDb(): Promise<void> {
  await pool.end();
}
