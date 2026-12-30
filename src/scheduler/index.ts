import { logger } from '../lib/logger';
import { closeDb } from '../lib/db';
import { closeRedis } from '../lib/redis';
import { startScheduler } from './scheduler';

/**
 * The scheduler process. Kept as a single dedicated service so there is exactly
 * one sweeper (unlike the worker, which scales out).
 */
const scheduler = startScheduler();

async function shutdown(signal: string) {
  logger.info({ signal }, 'scheduler shutting down');
  try {
    await scheduler.stop();
    await Promise.allSettled([closeRedis(), closeDb()]);
    logger.info('scheduler shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'error during scheduler shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
