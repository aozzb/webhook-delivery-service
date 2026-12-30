import type { PoolClient, QueryResult } from 'pg';
import { env } from '../config/env';
import { withTransaction } from './db';

/** Most rows a demo application may have in each table. */
export const DEMO_CAPS = { events: 100, endpoints: 3 };

/** Most demo sessions that may exist at once. Cleanup makes room again. */
export const DEMO_MAX_SESSIONS = 200;

// Any fixed number works, as long as nothing else uses it as an advisory lock.
const SESSION_CAP_LOCK = 7_346_001;

/** PUBLIC_BASE_URL as origin + path without trailing slashes. */
function publicBase(): { origin: string; path: string } {
  const base = new URL(env.PUBLIC_BASE_URL!); // required by env.ts in demo mode
  return { origin: base.origin, path: base.pathname.replace(/\/+$/, '') };
}

export function demoReceiverUrl(token: string): string {
  const { origin, path } = publicBase();
  return `${origin}${path}/demo/receiver/${token}`;
}

/**
 * Is this exactly one of our own demo receiver URLs? Works on the parsed URL, as
 * fetch() will see it: a string prefix check would accept look-alike hosts
 * (demo.example.com.evil.com) and paths that climb out with "..".
 */
export function isDemoReceiverUrl(url: URL): boolean {
  const { origin, path } = publicBase();
  const prefix = `${path}/demo/receiver/`;
  return (
    url.origin === origin &&
    url.pathname.startsWith(prefix) &&
    /^[0-9a-f]{64}$/.test(url.pathname.slice(prefix.length)) &&
    url.search === ''
  );
}

/** Demo tokens are credentials that appear in URLs, so keep them out of the logs. */
export function hideDemoToken(url: string): string {
  if (!env.DEMO_MODE) return url;
  return url.replace(/(\/demo\/(?:receiver|sessions)\/)[^/?]+/i, '$1[token]');
}

/**
 * Is there room for one more demo session? Call it in the transaction that creates
 * the session: the lock is held until that ends, so concurrent requests count one
 * at a time. (There is no row to lock here, unlike in insertWithinDemoCap.)
 */
export async function hasDemoSessionRoom(client: PoolClient): Promise<boolean> {
  await client.query('SELECT pg_advisory_xact_lock($1)', [SESSION_CAP_LOCK]);
  const { rows } = await client.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM demo_sessions'
  );
  return rows[0].c < DEMO_MAX_SESSIONS;
}

/**
 * Run an insert into `table` unless the demo application is at its cap for it
 * (then undefined). Locking the session row makes concurrent requests count one at
 * a time, so they cannot slip past the cap together. Non-demo applications are not
 * capped.
 */
export async function insertWithinDemoCap(
  applicationId: string,
  table: keyof typeof DEMO_CAPS,
  insert: (client: PoolClient) => Promise<QueryResult>
): Promise<QueryResult | undefined> {
  return withTransaction(async (client) => {
    const session = await client.query(
      'SELECT 1 FROM demo_sessions WHERE application_id = $1 FOR UPDATE',
      [applicationId]
    );
    if (session.rows.length > 0) {
      const { rows } = await client.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM ${table} WHERE application_id = $1`,
        [applicationId]
      );
      if (rows[0].c >= DEMO_CAPS[table]) return undefined;
    }
    return insert(client);
  });
}
