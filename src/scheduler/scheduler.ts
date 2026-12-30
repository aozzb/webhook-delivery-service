import { env } from '../config/env';
import { logger } from '../lib/logger';
import { startDemoCleanup } from './demo-cleanup';
import { sweepOnce } from './sweeper';

/**
 * Start the scheduler: one reconciling sweep right away (so a restart does not
 * add a whole interval of delay), then one per interval. In demo mode it also
 * cleans up old demo applications.
 *
 * stop() prevents further runs and waits for a running one. The caller owns
 * Redis, Postgres and exit.
 */
export function startScheduler(): { stop: () => Promise<void> } {
  let running: Promise<void> | undefined;

  async function sweep() {
    try {
      await sweepOnce();
    } catch (err) {
      logger.error({ err }, 'sweep failed');
    } finally {
      running = undefined;
    }
  }
  const tick = () => {
    if (running) return; // never let two sweeps overlap
    running = sweep();
  };

  logger.info(
    { intervalMs: env.SWEEP_INTERVAL_MS, batch: env.SWEEP_BATCH },
    'scheduler started (reconciling sweeper)'
  );
  tick();
  const interval = setInterval(tick, env.SWEEP_INTERVAL_MS);
  const demoCleanup = env.DEMO_MODE ? startDemoCleanup() : undefined;

  return {
    async stop() {
      clearInterval(interval);
      await Promise.all([running, demoCleanup?.stop()]);
    },
  };
}
