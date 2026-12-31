import { startApi } from './api';
import { logger } from './lib/logger';
import { closeDb } from './lib/db';
import { deliveryQueue } from './lib/queue';
import { closeRedis } from './lib/redis';
import { startScheduler } from './scheduler/scheduler';
import { startWorker } from './worker/worker';

/**
 * API, worker and scheduler in one Node process, for small deployments. They
 * share one Redis client and one Postgres pool, so only this file may close
 * those, handle signals or exit.
 */
const FORCE_EXIT_MS = 20_000;

type Component = { stop: () => Promise<void> };
let api: Component | undefined;
let worker: Component | undefined;
let scheduler: Component | undefined;
let shuttingDown = false;

async function main() {
  // Bind the port first: if that fails we exit before taking any jobs.
  api = await startApi();
  if (shuttingDown) return; // signalled while binding
  worker = startWorker();
  scheduler = startScheduler();
}

/**
 * Drain the worker while the API is still listening: in demo mode the worker
 * delivers to this same server. Events published meanwhile just wait in the queue
 * for the next start. Shared connections close last because every step needs them.
 */
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');

  setTimeout(() => {
    logger.error('forced shutdown after timeout');
    process.exit(1);
  }, FORCE_EXIT_MS);

  const steps: [string, () => Promise<unknown> | undefined][] = [
    ['scheduler', () => scheduler?.stop()],
    ['worker', () => worker?.stop()],
    ['api', () => api?.stop()],
    ['queue', () => deliveryQueue.close()],
    ['redis', closeRedis],
    ['postgres', closeDb],
  ];
  let exitCode = 0;
  for (const [step, stop] of steps) {
    try {
      await stop();
    } catch (err) {
      // Carry on: a failed step must not stop deliveries from draining.
      logger.error({ err, step }, 'error during shutdown');
      exitCode = 1;
    }
  }
  logger.info('shutdown complete');
  process.exit(exitCode);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch((err) => {
  logger.error({ err }, 'failed to start');
  process.exit(1);
});
