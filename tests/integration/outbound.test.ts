import { describe, it, expect, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type RequestListener } from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import type { Worker } from 'bullmq';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { pool } from '../../src/lib/db';
import { redis } from '../../src/lib/redis';
import { startTestWorker } from '../helpers/worker';
import { truncateAll, closeResources, deliveryStatus } from '../helpers/db';
import { waitFor } from '../helpers/wait';

const app = createApp();
let worker: Worker;
let closers: (() => Promise<void>)[] = [];

beforeEach(async () => {
  await truncateAll();
  worker = startTestWorker();
});
afterEach(async () => {
  await worker.close();
  await Promise.all(closers.map((close) => close()));
  closers = [];
});
afterAll(closeResources);

/** A local HTTP server that counts requests, closed after the test. */
async function serve(handler: RequestListener): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(
    () =>
      new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections();
      })
  );
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    hits: () => hits,
  };
}

/** Register an endpoint at `url`; returns a function that publishes one event to it. */
async function setup(url: string): Promise<() => Promise<string>> {
  const key = (await request(app).post('/applications').send({ name: 'o' })).body.api_key as string;
  const auth = { authorization: `Bearer ${key}` };
  await request(app).post('/endpoints').set(auth).send({ url, event_types: ['t'] });
  return async () => {
    const res = await request(app).post('/events').set(auth).send({ type: 't', payload: { n: 1 } });
    expect(res.status).toBe(202);
    return res.body.event_id as string;
  };
}

const untilStatus = (eventId: string, s: string) =>
  waitFor(async () => (await deliveryStatus(eventId)) === s, { label: s });

async function attempts(eventId: string) {
  const { rows } = await pool.query<{
    status_code: number | null;
    latency_ms: number;
    response_snippet: string | null;
    last_error: string | null;
  }>(
    `SELECT a.status_code, a.latency_ms, a.response_snippet, d.last_error
     FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
     WHERE d.event_id = $1 ORDER BY a.id`,
    [eventId]
  );
  return rows;
}

describe('redirects', () => {
  it.each([302, 307])('does not follow a %i and fails permanently', async (status) => {
    const internal = await serve((_req, res) => res.end('internal secret'));
    const receiver = await serve((_req, res) => {
      res.writeHead(status, { location: internal.url }).end('moved');
    });
    const eventId = await (await setup(receiver.url))();
    // waitFor any terminal state, so a followed redirect fails on the asserts below.
    await waitFor(async () => (await deliveryStatus(eventId)) !== 'pending', { label: 'terminal' });

    expect(internal.hits()).toBe(0);
    expect(await deliveryStatus(eventId)).toBe('failed');
    const rows = await attempts(eventId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status_code).toBe(status);
    expect(rows[0].last_error).toBe(`redirect not followed (HTTP ${status})`);
  });

  it('closes the circuit breaker, because the endpoint is reachable', async () => {
    const receiver = await serve((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
    });
    const publish = await setup(receiver.url);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM endpoints');
    const k = `cb:${rows[0].id}`;
    await redis.hset(k, 'state', 'open', 'openedAt', '0', 'halfOpenInFlight', '0');

    await untilStatus(await publish(), 'failed');
    expect(await redis.exists(k)).toBe(0);
  });
});

describe('response bodies', () => {
  it('stops reading an endless body and closes the connection', async () => {
    let closed = false;
    const receiver = await serve((_req, res) => {
      res.writeHead(200);
      const timer = setInterval(() => res.write('x'.repeat(16 * 1024)), 5);
      res.on('close', () => {
        closed = true;
        clearInterval(timer);
      });
    });
    const eventId = await (await setup(receiver.url))();
    await untilStatus(eventId, 'succeeded');

    const [attempt] = await attempts(eventId);
    expect(attempt.latency_ms).toBeLessThan(env.DELIVERY_TIMEOUT_MS / 2);
    expect(attempt.response_snippet).toBe('x'.repeat(500));
    await waitFor(async () => closed, { label: 'connection closed', timeout: 2000 });
  });

  it('strips NUL characters, which Postgres text columns reject', async () => {
    const receiver = await serve((_req, res) => res.end('a\u0000b\u0000c'));
    const eventId = await (await setup(receiver.url))();
    await untilStatus(eventId, 'succeeded');
    const rows = await attempts(eventId);
    expect(rows).toHaveLength(1);
    expect(rows[0].response_snippet).toBe('abc');
  });

  it('still retries a 500 with a large body', async () => {
    let n = 0;
    const receiver = await serve((_req, res) => {
      res.statusCode = ++n === 1 ? 500 : 200;
      res.end('e'.repeat(5 * 1024 * 1024));
    });
    const eventId = await (await setup(receiver.url))();
    await untilStatus(eventId, 'succeeded');
    const rows = await attempts(eventId);
    expect(rows.map((r) => r.status_code)).toEqual([500, 200]);
    expect(rows[0].response_snippet).toBe('e'.repeat(500));
  });

  it.each([
    ['breaks off', true],
    ['stalls until the timeout', false],
  ])('classifies by status when the body %s', async (_name, destroy) => {
    const receiver = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('partial');
      if (destroy) setTimeout(() => res.destroy(), 50);
    });
    const eventId = await (await setup(receiver.url))();
    await untilStatus(eventId, 'succeeded');
    const rows = await attempts(eventId);
    expect(rows.map((r) => r.status_code)).toEqual([200]);
  });
});
