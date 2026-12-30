import { logger } from '../lib/logger';
import { closeRedis } from '../lib/redis';
import { closeDb } from '../lib/db';
import { startWorker } from './worker';

/** The delivery worker process. */
const worker = startWorker();

/**
 * Graceful shutdown: worker.stop() stops picking up new jobs and waits for
 * in-flight jobs to finish (BullMQ releases their locks if interrupted), then
 * we close DB and Redis. A hard timeout guards against a stuck job.
 */
async function shutdown(signal: string) {
  logger.info({ signal }, 'worker shutting down');

  const forced = setTimeout(() => {
    logger.error('forced worker shutdown after timeout');
    process.exit(1);
  }, 15_000);
  forced.unref();

  try {
    await worker.stop();
    await Promise.allSettled([closeRedis(), closeDb()]);
    logger.info('worker shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'error during worker shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
