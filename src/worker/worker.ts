import { Worker } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { redis } from '../lib/redis';
import { DELIVERY_QUEUE, type DeliveryJobData } from '../lib/queue';
import { processDelivery } from './processor';
import { backoffDelay } from './backoff';

/**
 * Start the delivery worker. Consumes jobs from the `deliveries` queue and
 * runs the delivery processor. Retry scheduling is BullMQ-native: `attempts`
 * comes from the job, and the custom backoff strategy supplies the delay.
 *
 * stop() stops picking up new jobs and waits for in-flight ones to finish. The
 * caller owns Redis, Postgres and exit.
 */
export function startWorker(): { stop: () => Promise<void> } {
  const worker = new Worker<DeliveryJobData>(DELIVERY_QUEUE, processDelivery, {
    connection: redis,
    concurrency: env.WORKER_CONCURRENCY,
    // Seconds to block waiting for a job before asking Redis again.
    drainDelay: env.WORKER_DRAIN_DELAY_SEC,
    settings: {
      // BullMQ calls this with the post-increment attempt count.
      backoffStrategy: (attemptsMade: number) => backoffDelay(attemptsMade),
    },
  });

  worker.on('failed', (job, err) => {
    logger.warn({ jobId: job?.id, err: err.message }, 'job failed (retry or dead)');
  });
  worker.on('error', (err) => {
    logger.error({ err }, 'worker error');
  });

  logger.info(
    { concurrency: env.WORKER_CONCURRENCY, maxAttempts: env.MAX_ATTEMPTS },
    'delivery worker started'
  );

  return { stop: () => worker.close() };
}
