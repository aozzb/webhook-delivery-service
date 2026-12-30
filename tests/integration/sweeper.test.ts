import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { Worker } from 'bullmq';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { pool } from '../../src/lib/db';
import { DELIVERY_QUEUE, deliveryQueue } from '../../src/lib/queue';
import { redis } from '../../src/lib/redis';
import { sweepOnce } from '../../src/scheduler/sweeper';
import { startReceiver, type TestReceiver } from '../helpers/receiver';
import { startTestWorker } from '../helpers/worker';
import {
  truncateAll,
  closeResources,
  deliveryStatus,
  attemptCount,
  deliveryIdFor,
} from '../helpers/db';
import { waitFor } from '../helpers/wait';

const app = createApp();
let receiver: TestReceiver;
// Started per test, only once the stranded state has been set up and swept.
let worker: Worker | undefined;

beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(async () => {
  await receiver.close();
  await closeResources();
});
beforeEach(async () => {
  await truncateAll();
  receiver.reset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await worker?.close();
  worker = undefined;
});

async function setup(): Promise<string> {
  const key = (await request(app).post('/applications').send({ name: 's' })).body.api_key as string;
  const ep = await request(app)
    .post('/endpoints')
    .set('authorization', `Bearer ${key}`)
    .send({ url: receiver.url, event_types: ['t'] });
  receiver.setSecret(ep.body.secret);
  return key;
}

/** Publish with no worker running: leaves a due 'pending' row and a waiting job. */
async function publish(key: string): Promise<{ eventId: string; deliveryId: string }> {
  const res = await request(app)
    .post('/events')
    .set('authorization', `Bearer ${key}`)
    .send({ type: 't', payload: { n: 1 } });
  expect(res.status).toBe(202);
  const eventId = res.body.event_id as string;
  return { eventId, deliveryId: await deliveryIdFor(eventId) };
}

/** Replace the delivery's job with one BullMQ really failed, leaving the row alone. */
async function failJob(deliveryId: string): Promise<void> {
  await (await deliveryQueue.getJob(deliveryId))?.remove();
  await deliveryQueue.add('deliver', { deliveryId }, { jobId: deliveryId, attempts: 1 });
  const failing = new Worker(
    DELIVERY_QUEUE,
    async () => {
      throw new Error('postgres unreachable');
    },
    { connection: redis }
  );
  try {
    await waitFor(async () => (await jobState(deliveryId)) === 'failed', { label: 'job failed' });
  } finally {
    await failing.close();
  }
}

const jobState = async (deliveryId: string) =>
  (await deliveryQueue.getJob(deliveryId))?.getState();

const untilSucceeded = (eventId: string) =>
  waitFor(async () => (await deliveryStatus(eventId)) === 'succeeded', { label: 'succeeded' });

async function secondsUntilDue(deliveryId: string): Promise<number> {
  const { rows } = await pool.query<{ s: string }>(
    'SELECT extract(epoch FROM next_attempt_at - now()) AS s FROM deliveries WHERE id = $1',
    [deliveryId]
  );
  return Number(rows[0].s);
}

describe('sweepOnce', () => {
  it('recovers a pending row whose job failed, and the worker delivers it', async () => {
    const { eventId, deliveryId } = await publish(await setup());
    await failJob(deliveryId);
    expect(await deliveryStatus(eventId)).toBe('pending');

    expect(await sweepOnce()).toBe(1);
    const job = await deliveryQueue.getJob(deliveryId);
    expect(job?.opts.attempts).toBe(env.MAX_ATTEMPTS); // fresh budget
    expect(job?.attemptsMade).toBe(0);

    worker = startTestWorker();
    await untilSucceeded(eventId);
    expect(await attemptCount(eventId)).toBe(1);
  });

  it('waits 60s before recovering a job that fails the same way again', async () => {
    const { deliveryId } = await publish(await setup());
    await failJob(deliveryId);
    expect(await sweepOnce()).toBe(1);
    const due = await secondsUntilDue(deliveryId);
    expect(due).toBeGreaterThan(50);
    expect(due).toBeLessThanOrEqual(60);

    await failJob(deliveryId);
    expect(await sweepOnce()).toBe(0);
    expect(await jobState(deliveryId)).toBe('failed');
  });

  it('recovers a pending row with no job (Redis wiped), and the worker delivers it', async () => {
    const { eventId } = await publish(await setup());
    await redis.flushdb();

    expect(await sweepOnce()).toBe(1);
    worker = startTestWorker();
    await untilSucceeded(eventId);
  });

  it.each([
    ['waiting', 0],
    ['delayed', 60_000],
  ])('leaves a %s job unchanged and does not count it', async (state, delay) => {
    const { deliveryId } = await publish(await setup());
    await (await deliveryQueue.getJob(deliveryId))!.remove();
    // attempts: 7 marks this exact job, so a replacement would be noticed.
    await deliveryQueue.add('deliver', { deliveryId }, { jobId: deliveryId, attempts: 7, delay });
    const before = await redis.hgetall(deliveryQueue.toKey(deliveryId));
    expect(before.data).toBeDefined();

    expect(await sweepOnce()).toBe(0);
    expect(await jobState(deliveryId)).toBe(state);
    expect(await redis.hgetall(deliveryQueue.toKey(deliveryId))).toEqual(before);
    expect(await secondsUntilDue(deliveryId)).toBeLessThanOrEqual(0);
  });

  it("leaves a 'dead' row and its failed job untouched", async () => {
    const { eventId, deliveryId } = await publish(await setup());
    await failJob(deliveryId);
    await pool.query("UPDATE deliveries SET status = 'dead' WHERE id = $1", [deliveryId]);

    expect(await sweepOnce()).toBe(0);
    expect(await deliveryStatus(eventId)).toBe('dead');
    expect(await jobState(deliveryId)).toBe('failed');
  });

  it('does not re-enqueue a row that turns dead while the sweep is running', async () => {
    const { eventId, deliveryId } = await publish(await setup());
    await failJob(deliveryId);
    // Interleave the worker's markDead between the sweep's SELECT and its lookup.
    const getJob = deliveryQueue.getJob.bind(deliveryQueue);
    vi.spyOn(deliveryQueue, 'getJob').mockImplementationOnce(async (id) => {
      await pool.query("UPDATE deliveries SET status = 'dead' WHERE id = $1", [deliveryId]);
      return getJob(id);
    });

    expect(await sweepOnce()).toBe(0);
    expect(await deliveryStatus(eventId)).toBe('dead');
    expect(await jobState(deliveryId)).toBe('failed');
  });

  it('continues with the remaining rows when one errors', async () => {
    const key = await setup();
    // One at a time: failJob's temporary worker takes any waiting job.
    const bad = await publish(key);
    await failJob(bad.deliveryId);
    const good = await publish(key);
    await failJob(good.deliveryId);
    // Sweep the bad row first, and hold its job lock so remove() really throws.
    await pool.query(
      "UPDATE deliveries SET next_attempt_at = now() - interval '1 minute' WHERE id = $1",
      [bad.deliveryId]
    );
    await redis.set(`${deliveryQueue.toKey(bad.deliveryId)}:lock`, 'someone-else');

    expect(await sweepOnce()).toBe(1);
    expect(await jobState(bad.deliveryId)).toBe('failed');
    expect(await jobState(good.deliveryId)).toBe('waiting');
  });
});
