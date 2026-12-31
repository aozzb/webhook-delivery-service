import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import type { Worker } from 'bullmq';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { pool } from '../../src/lib/db';
import { deliveryQueue } from '../../src/lib/queue';
import { redis } from '../../src/lib/redis';
import { checkGate, onFailure, releaseTrial } from '../../src/worker/circuit-breaker';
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
let worker: Worker;
let receiver: TestReceiver;

beforeAll(async () => {
  receiver = await startReceiver();
  worker = startTestWorker();
});
afterAll(async () => {
  await worker.close();
  await receiver.close();
  await closeResources();
});
beforeEach(async () => {
  await truncateAll();
  receiver.reset();
});

const HALF_OPEN_TTL_MS = 2 * (env.CB_OPEN_MS + env.DELIVERY_TIMEOUT_MS);
const DEFAULT_TTL_MS = Math.max(10 * 60 * 1000, 2 * env.CB_OPEN_MS);

async function setup(): Promise<{ key: string; endpointId: string }> {
  const key = (await request(app).post('/applications').send({ name: 'cb' })).body.api_key as string;
  const ep = await request(app)
    .post('/endpoints')
    .set('authorization', `Bearer ${key}`)
    .send({ url: receiver.url, event_types: ['t'] });
  receiver.setSecret(ep.body.secret);
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM endpoints');
  return { key, endpointId: rows[0].id };
}
async function publish(key: string): Promise<string> {
  const res = await request(app)
    .post('/events')
    .set('authorization', `Bearer ${key}`)
    .send({ type: 't', payload: { n: 1 } });
  expect(res.status).toBe(202);
  return res.body.event_id as string;
}
const untilStatus = (eventId: string, s: string) =>
  waitFor(() => deliveryStatus(eventId).then((v) => (v === s ? v : undefined)), { label: s });

/** Seed an open breaker. openedAt=0 means the cooldown is over: next check is a trial. */
const seedOpen = (endpointId: string, openedAt = 0) =>
  redis.hset(`cb:${endpointId}`, 'state', 'open', 'openedAt', String(openedAt), 'halfOpenInFlight', '0');

describe('circuit breaker via the real worker', () => {
  it('closes when a half-open trial gets a permanent 4xx, so the next delivery goes out', async () => {
    const { key, endpointId } = await setup();
    await seedOpen(endpointId);
    receiver.setMode('400');
    const trial = await publish(key);
    await untilStatus(trial, 'failed');

    receiver.setMode('ok');
    const next = await publish(key);
    await untilStatus(next, 'succeeded');
    expect(await attemptCount(next)).toBe(1);
    expect(receiver.received.map((r) => r.id)).toEqual([trial, next]);
  });

  it('releases the trial slot when the trial is throttled, and later delivers', async () => {
    const { key, endpointId } = await setup();
    await seedOpen(endpointId);
    // Fill the endpoint's concurrency cap so acquire() throttles the trial.
    await redis.set(`cc:${endpointId}`, env.ENDPOINT_MAX_CONCURRENCY);
    const eventId = await publish(key);
    const deliveryId = await deliveryIdFor(eventId);
    await waitFor(async () => (await deliveryQueue.getJob(deliveryId))?.isDelayed(), {
      label: 'job throttled',
    });
    expect(await redis.hmget(`cb:${endpointId}`, 'state', 'halfOpenInFlight')).toEqual([
      'half-open',
      '0',
    ]);

    await redis.del(`cc:${endpointId}`);
    await untilStatus(eventId, 'succeeded');
    expect(await attemptCount(eventId)).toBe(1); // throttling consumed no attempt
  });

  it('replay clears an open breaker and succeeds on its first attempt', async () => {
    const { key, endpointId } = await setup();
    receiver.setMode('500');
    const eventId = await publish(key);
    await untilStatus(eventId, 'dead');
    const deliveryId = await deliveryIdFor(eventId);

    receiver.reset(); // healthy again
    await seedOpen(endpointId, Date.now()); // still cooling down
    const res = await request(app)
      .post(`/deliveries/${deliveryId}/replay`)
      .set('authorization', `Bearer ${key}`);
    expect(res.status).toBe(202);
    await untilStatus(eventId, 'succeeded');

    const { rows } = await pool.query('SELECT attempts_count FROM deliveries WHERE id = $1', [
      deliveryId,
    ]);
    expect(rows[0].attempts_count).toBe(1);
    expect(receiver.received).toHaveLength(1);
  });
});

describe('circuit breaker state in Redis', () => {
  const id = 'state-test';
  const k = `cb:${id}`;

  it('sets a TTL on the failure counter and on the open state', async () => {
    await onFailure(id);
    expect(await redis.pttl(k)).toBeGreaterThan(DEFAULT_TTL_MS - 5000);

    await redis.del(k);
    await redis.hset(k, 'failures', env.CB_FAILURE_THRESHOLD - 1);
    await onFailure(id);
    expect(await redis.hget(k, 'state')).toBe('open');
    const ttl = await redis.pttl(k);
    expect(ttl).toBeGreaterThan(DEFAULT_TTL_MS - 5000);
    expect(ttl).toBeLessThanOrEqual(DEFAULT_TTL_MS);
  });

  it('sets the half-open TTL on entry and does not extend it on blocked checks', async () => {
    await seedOpen(id);
    expect(await checkGate(id)).toBe('half-open');
    const ttl = await redis.pttl(k);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(HALF_OPEN_TTL_MS);

    await redis.pexpire(k, 1000);
    expect(await checkGate(id)).toBe('open'); // blocked: trial slot is taken
    const after = await redis.pttl(k);
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThanOrEqual(1000);
  });

  it('goes back to the longer TTL when a half-open trial fails', async () => {
    await seedOpen(id);
    await checkGate(id);
    await onFailure(id);
    expect(await redis.hget(k, 'state')).toBe('open');
    expect(await redis.pttl(k)).toBeGreaterThan(HALF_OPEN_TTL_MS);
  });

  it('frees the slot on release even if other deliveries were blocked meanwhile', async () => {
    await seedOpen(id);
    expect(await checkGate(id)).toBe('half-open');
    expect(await checkGate(id)).toBe('open');
    expect(await checkGate(id)).toBe('open');
    await releaseTrial(id);
    expect(await checkGate(id)).toBe('half-open');
  });

  it('never releases below 0 or recreates a cleared key', async () => {
    await releaseTrial(id);
    expect(await redis.exists(k)).toBe(0);
    await seedOpen(id);
    await releaseTrial(id);
    expect(await redis.hget(k, 'halfOpenInFlight')).toBe('0');
  });
});
