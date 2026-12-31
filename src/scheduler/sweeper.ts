import { pool } from '../lib/db';
import { deliveryQueue, enqueueDelivery } from '../lib/queue';
import { env } from '../config/env';
import { logger } from '../lib/logger';

// How long a delivery recovered from a failed job waits before the sweeper may
// recover it again, so a job that keeps failing is not re-enqueued every sweep.
const FAILED_JOB_COOLDOWN_SEC = 60;

/**
 * Reconciling sweep: the backstop for Postgres and the queue disagreeing.
 *
 * It finds due 'pending' deliveries that no job will ever finish:
 *  - No job: publish commits the row before enqueuing, so a crash in between
 *    leaves none. Same if Redis is wiped, so the queue is fully rebuildable from
 *    Postgres. Enqueue one.
 *  - A 'failed' job: BullMQ gave up without the worker recording an outcome
 *    (Postgres was unreachable, or the job stalled too often). Because
 *    jobId = deliveryId, add() would be deduped against it, so replace it. The
 *    new job gets a full attempt budget on purpose: the old one was used up by
 *    our own outage, not necessarily by the receiver.
 *
 * It is safe to run repeatedly: a job in any other state (waiting, active,
 * delayed) is still going to run and is left alone.
 *
 * Returns the number of deliveries actually enqueued.
 */
export async function sweepOnce(): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM deliveries
     WHERE status = 'pending' AND next_attempt_at <= now()
     ORDER BY next_attempt_at ASC
     LIMIT $1`,
    [env.SWEEP_BATCH]
  );

  let enqueued = 0;
  for (const row of rows) {
    try {
      if (await recover(row.id)) enqueued++;
    } catch (err) {
      logger.error({ err, deliveryId: row.id }, 'sweeper could not recover delivery');
    }
  }
  if (enqueued > 0) {
    logger.info({ enqueued }, 'sweeper re-enqueued due pending deliveries');
  }
  return enqueued;
}

/** Enqueue the delivery if it has no live job. Returns whether it did. */
async function recover(deliveryId: string): Promise<boolean> {
  const job = await deliveryQueue.getJob(deliveryId);
  if (job) {
    if ((await job.getState()) !== 'failed') return false;

    // Update first, as a claim: the worker may have marked the row dead since the
    // SELECT, and then its failed job must stay. If we crash after this, the row
    // is simply due again once the cooldown passes.
    const claimed = await pool.query(
      `UPDATE deliveries
       SET next_attempt_at = now() + make_interval(secs => $2)
       WHERE id = $1 AND status = 'pending'`,
      [deliveryId, FAILED_JOB_COOLDOWN_SEC]
    );
    if (claimed.rowCount === 0) return false;
    await job.remove();
  }
  await enqueueDelivery(deliveryId);
  return true;
}
