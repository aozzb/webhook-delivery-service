import { pool } from '../lib/db';
import { logger } from '../lib/logger';

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Delete demo applications older than 24 hours; their endpoints, events and
 * deliveries cascade. The join on demo_sessions is what protects every other
 * application. Returns the number deleted.
 */
export async function cleanupDemoApplications(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM applications a
     USING demo_sessions s
     WHERE s.application_id = a.id AND a.created_at < now() - interval '24 hours'`
  );
  return rowCount ?? 0;
}

/** Clean up now and then hourly. stop() waits for a running cleanup. */
export function startDemoCleanup(): { stop: () => Promise<void> } {
  const run = async () => {
    try {
      const deleted = await cleanupDemoApplications();
      if (deleted > 0) logger.info({ deleted }, 'deleted old demo applications');
    } catch (err) {
      logger.error({ err }, 'demo cleanup failed');
    }
  };
  let running = run();
  const interval = setInterval(() => {
    running = run();
  }, CLEANUP_INTERVAL_MS);

  return {
    async stop() {
      clearInterval(interval);
      await running;
    },
  };
}
