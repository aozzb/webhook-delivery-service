import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import type { Worker } from 'bullmq';
import { env } from '../../src/config/env';
import { createApp } from '../../src/app';
import { generateApiKey, hashApiKey } from '../../src/lib/crypto';
import { pool } from '../../src/lib/db';
import { demoReceiverUrl } from '../../src/lib/demo';
import { enqueueDelivery } from '../../src/lib/queue';
import { sign } from '../../src/lib/signing';
import { assertUrlAllowed, SsrfBlockedError } from '../../src/lib/ssrf';
import { cleanupDemoApplications } from '../../src/scheduler/demo-cleanup';
import { startScheduler } from '../../src/scheduler/scheduler';
import { startTestWorker } from '../helpers/worker';
import { truncateAll, closeResources, deliveryStatus, deliveryIdFor } from '../helpers/db';
import { waitFor } from '../helpers/wait';

// createApp() reads DEMO_MODE when called, so one process can hold both kinds.
let demo: Server; // listens for real: the worker delivers back to it
let worker: Worker;
let base: string;

beforeAll(async () => {
  env.DEMO_MODE = true;
  demo = createApp().listen(0, '127.0.0.1');
  await once(demo, 'listening');
  base = `http://127.0.0.1:${(demo.address() as AddressInfo).port}`;
});
afterAll(async () => {
  demo.closeAllConnections();
  await new Promise((r) => demo.close(r));
  await closeResources();
});
beforeEach(async () => {
  env.DEMO_MODE = true;
  env.PUBLIC_BASE_URL = base;
  env.CLIENT_IP_HEADER = undefined;
  await truncateAll();
  worker = startTestWorker();
  // Closing a worker that is still connecting makes ioredis reject unhandled.
  await worker.waitUntilReady();
});
afterEach(async () => {
  await worker.close();
});

// Every call gets its own IP unless it asks for one, so limits don't leak between tests.
let ipCounter = 0;
const nextIp = () => `198.51.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

interface Session {
  api_key: string;
  token: string;
}
async function createSession(): Promise<Session> {
  const res = await request(demo).post('/demo/sessions').set('x-forwarded-for', nextIp());
  expect(res.status).toBe(201);
  return res.body;
}
async function setMode(s: Session, mode: string) {
  const res = await request(demo)
    .put(`/demo/sessions/${s.token}/mode`)
    .set('x-forwarded-for', nextIp())
    .send({ mode });
  expect(res.status).toBe(200);
}
const post = (path: string, s: Session, body: object = {}) =>
  request(demo)
    .post(path)
    .set('authorization', `Bearer ${s.api_key}`)
    .set('x-forwarded-for', nextIp())
    .send(body);
async function publish(s: Session): Promise<string> {
  const res = await post('/events', s, { type: 'demo.event', payload: { n: 1 } });
  expect(res.status).toBe(202);
  return res.body.event_id;
}
const untilStatus = (eventId: string, s: string) =>
  waitFor(async () => (await deliveryStatus(eventId)) === s, { label: s });

async function attempts(eventId: string) {
  const { rows } = await pool.query<{ status_code: number | null; error: string | null }>(
    `SELECT a.status_code, a.error
     FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
     WHERE d.event_id = $1 ORDER BY a.id`,
    [eventId]
  );
  return rows;
}
const untilFirstAttempt = (eventId: string) =>
  waitFor(async () => (await attempts(eventId))[0], { label: 'first attempt' });

async function sessionRow(s: Session) {
  const { rows } = await pool.query<{ application_id: string; endpoint_id: string; secret: string }>(
    `SELECT s.application_id, s.endpoint_id, ep.secret
     FROM demo_sessions s JOIN endpoints ep ON ep.id = s.endpoint_id WHERE s.token = $1`,
    [s.token]
  );
  return rows[0];
}

describe('demo flow', () => {
  it('goes 500 -> dead -> mode 200 -> replay -> succeeded', async () => {
    const s = await createSession();
    await setMode(s, '500');
    const eventId = await publish(s);
    await untilStatus(eventId, 'dead');

    await setMode(s, '200');
    const res = await post(`/deliveries/${await deliveryIdFor(eventId)}/replay`, s);
    expect(res.status).toBe(202);
    await untilStatus(eventId, 'succeeded');
    expect((await attempts(eventId)).map((a) => a.status_code)).toEqual([500, 500, 500, 500, 200]);
  });

  it('retries a 429', async () => {
    const s = await createSession();
    await setMode(s, '429');
    const eventId = await publish(s);
    expect((await untilFirstAttempt(eventId)).status_code).toBe(429);
    await setMode(s, '200');
    await untilStatus(eventId, 'succeeded');
  });

  it('records a timeout as an error and retries it', async () => {
    const s = await createSession();
    await setMode(s, 'timeout');
    const eventId = await publish(s);
    const first = await untilFirstAttempt(eventId);
    expect(first.status_code).toBeNull();
    expect(first.error).toMatch(/timeout/i);
    await setMode(s, '200');
    await untilStatus(eventId, 'succeeded');
  });

  it('rejects an unknown mode (400) and an unknown token (404)', async () => {
    const s = await createSession();
    const put = (token: string, mode: string) =>
      request(demo).put(`/demo/sessions/${token}/mode`).set('x-forwarded-for', nextIp()).send({ mode });
    expect((await put(s.token, '302')).status).toBe(400);
    expect((await put('0'.repeat(64), '200')).status).toBe(404);
  });
});

describe('demo page', () => {
  it('serves GET /demo and redirects GET / to it', async () => {
    const page = await request(demo).get('/demo');
    expect(page.status).toBe(200);
    expect(page.type).toBe('text/html');
    expect(page.text).toContain('Start demo');

    const root = await request(demo).get('/');
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe('/demo');
  });
});

describe('demo receiver', () => {
  it('verifies the signature over the raw body', async () => {
    const s = await createSession();
    const { secret } = await sessionRow(s);
    const raw = '{ "n":  1 }'; // whitespace that re-serializing would lose
    const now = Math.floor(Date.now() / 1000);
    const send = (body: string, ts: number, signature: string) =>
      request(demo)
        .post(`/demo/receiver/${s.token}`)
        .set('content-type', 'application/json')
        .set('x-webhook-timestamp', String(ts))
        .set('x-webhook-signature', signature)
        .send(body);

    const good = `sha256=${sign(secret, String(now), raw)}`;
    expect((await send(raw, now, good)).status).toBe(200);
    expect((await send('{"n":2}', now, good)).status).toBe(401);
    expect((await send(raw, now, 'sha256=nope')).status).toBe(401);
    const old = now - 3600;
    expect((await send(raw, old, sign(secret, String(old), raw))).status).toBe(401);
    expect((await request(demo).post(`/demo/receiver/${s.token}`)).status).toBe(401);
  });

  it('is not rate-limited', async () => {
    const s = await createSession();
    const statuses = new Set<number>();
    for (let i = 0; i < 100; i++) {
      const res = await request(demo)
        .post(`/demo/receiver/${s.token}`)
        .set('x-forwarded-for', '203.0.113.99');
      statuses.add(res.status);
    }
    expect([...statuses]).toEqual([401]);
  });
});

describe('demo URL restrictions', () => {
  const T = 'a'.repeat(64);

  it('accepts only its own receiver URLs', async () => {
    env.PUBLIC_BASE_URL = 'https://demo.example.com/app/';
    const ok = `https://demo.example.com/app/demo/receiver/${T}`;
    expect(demoReceiverUrl(T)).toBe(ok);
    await expect(assertUrlAllowed(ok)).resolves.toBeUndefined();
    // The same URL once parsed, which is also how fetch() would read it.
    await expect(
      assertUrlAllowed(`HTTPS://DEMO.example.com:443/app/x/../demo/receiver/${T}`)
    ).resolves.toBeUndefined();

    for (const bad of [
      'https://example.com/hook',
      `https://demo.example.com.evil.com/app/demo/receiver/${T}`,
      `https://evil-demo.example.com/app/demo/receiver/${T}`,
      `https://demo.example.com@evil.com/app/demo/receiver/${T}`,
      `https://evil.com/https://demo.example.com/app/demo/receiver/${T}`,
      `https://evil.com\\@demo.example.com/app/demo/receiver/${T}`,
      `http://demo.example.com/app/demo/receiver/${T}`,
      `https://demo.example.com:8443/app/demo/receiver/${T}`,
      `https://demo.example.com/demo/receiver/${T}`,
      'https://demo.example.com/app/events',
      'https://demo.example.com/app/demo/receiver/',
      'https://demo.example.com/app/demo/receiver/../sessions',
      'https://demo.example.com/app/demo/receiver/%2e%2e/sessions',
      'https://demo.example.com/app/demo/receiver/..%2fsessions',
      'https://demo.example.com/app/demo/receiver/..\\sessions',
      `https://demo.example.com/app/demo/receiver/${T}/../../../events`,
    ]) {
      await expect(assertUrlAllowed(bad), bad).rejects.toBeInstanceOf(SsrfBlockedError);
    }
  });

  it('rejects other URLs at endpoint creation', async () => {
    const s = await createSession();
    const create = (url: string) => post('/endpoints', s, { url, event_types: ['demo.event'] });
    for (const url of [
      'https://example.com/hook',
      `${base}/demo/receiver/../sessions`,
      `${base.replace('127.0.0.1', '127.0.0.1.evil.com')}/demo/receiver/${s.token}`,
    ]) {
      const res = await create(url);
      expect(res.status, url).toBe(400);
      expect(res.body.error).toBe('url rejected');
    }
    expect((await create(demoReceiverUrl(s.token))).status).toBe(201);
  });

  it('rejects other URLs in the worker, without sending anything', async () => {
    let hits = 0;
    const other = createServer((_req, res) => {
      hits++;
      res.end();
    }).listen(0, '127.0.0.1');
    await once(other, 'listening');
    try {
      const outside = `http://127.0.0.1:${(other.address() as AddressInfo).port}/hook`;
      for (const url of [outside, `${base}/demo/receiver/../sessions`]) {
        const s = await createSession();
        // Straight into the table, as if it predated demo mode.
        await pool.query('UPDATE endpoints SET url = $2 WHERE id = $1', [
          (await sessionRow(s)).endpoint_id,
          url,
        ]);
        const eventId = await publish(s);
        await untilStatus(eventId, 'failed');
        expect((await attempts(eventId)).map((a) => a.error)).toEqual([
          expect.stringContaining('SSRF blocked'),
        ]);
      }
      expect(hits).toBe(0);
    } finally {
      other.closeAllConnections();
      other.close();
    }
  });
});

describe('demo limits', () => {
  it('disables POST /applications', async () => {
    expect((await request(demo).post('/applications').send({ name: 'x' })).status).toBe(403);
  });

  it.each([
    ['session creation', 'post', '/demo/sessions', 10],
    ['endpoint creation', 'post', '/endpoints', 10],
    ['publishing', 'post', '/events', 60],
    ['replay', 'post', '/deliveries/00000000-0000-0000-0000-000000000000/replay', 30],
    ['mode changes', 'put', `/demo/sessions/${'0'.repeat(64)}/mode`, 30],
  ] as const)('rate-limits %s per IP', async (_name, method, path, limit) => {
    const ip = nextIp();
    const statuses: number[] = [];
    for (let i = 0; i <= limit; i++) {
      statuses.push((await request(demo)[method](path).set('x-forwarded-for', ip)).status);
    }
    expect(statuses.slice(0, limit)).not.toContain(429);
    expect(statuses[limit]).toBe(429);
    const otherIp = await request(demo)[method](path).set('x-forwarded-for', nextIp());
    expect(otherIp.status).not.toBe(429);
  });

  describe('client address', () => {
    /** The status after `n` earlier requests, each with the headers `headers(i)` gives. */
    async function statusAfter(n: number, headers: (i: number) => Record<string, string>) {
      let status = 0;
      for (let i = 0; i <= n; i++) {
        status = (await request(demo).post('/endpoints').set(headers(i))).status;
      }
      return status;
    }

    it('uses CLIENT_IP_HEADER, so changing X-Forwarded-For does not reset the limit', async () => {
      env.CLIENT_IP_HEADER = 'x-real-ip';
      const ip = nextIp();
      const from = (realIp: string) => () => ({ 'x-real-ip': realIp, 'x-forwarded-for': nextIp() });
      expect(await statusAfter(9, from(ip))).toBe(401);
      expect(await statusAfter(0, from(ip))).toBe(429);
      expect(await statusAfter(0, from(nextIp()))).toBe(401);
    });

    it('groups IPv6 addresses by subnet', async () => {
      env.CLIENT_IP_HEADER = 'x-real-ip';
      const same = (i: number) => ({ 'x-real-ip': `2001:db8:1:2::${i + 1}` });
      expect(await statusAfter(10, same)).toBe(429);
      expect(await statusAfter(0, () => ({ 'x-real-ip': '2001:db8:2:2::1' }))).toBe(401);
    });

    it('ignores X-Real-IP without CLIENT_IP_HEADER', async () => {
      const ip = nextIp();
      const headers = () => ({ 'x-real-ip': nextIp(), 'x-forwarded-for': ip });
      expect(await statusAfter(10, headers)).toBe(429);
    });

    it.each([
      ['missing', undefined],
      ['not an IP', 'unknown'],
      ['a list', '203.0.113.1, 203.0.113.2'],
    ])('falls back to req.ip when the header is %s', async (_name, value) => {
      env.CLIENT_IP_HEADER = 'x-real-ip';
      const from = (ip: string) => (): Record<string, string> => ({
        'x-forwarded-for': ip,
        ...(value && { 'x-real-ip': value }),
      });
      expect(await statusAfter(10, from(nextIp()))).toBe(429);
      expect(await statusAfter(0, from(nextIp()))).toBe(401);
    });
  });

  it('allows 200 sessions at once, even for concurrent requests', async () => {
    await pool.query(
      `WITH a AS (
         INSERT INTO applications (name, api_key_hash)
         SELECT 'demo', 'filler-' || n FROM generate_series(1, 195) n RETURNING id
       ), e AS (
         INSERT INTO endpoints (application_id, url, secret, event_types)
         SELECT id, 'http://filler.invalid', 'x', ARRAY['x'] FROM a RETURNING id, application_id
       )
       INSERT INTO demo_sessions (token, application_id, endpoint_id)
       SELECT id::text, application_id, id FROM e`
    );
    const results = await Promise.all(
      Array.from({ length: 12 }, async () =>
        request(demo).post('/demo/sessions').set('x-forwarded-for', nextIp())
      )
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    const busy = results.filter((r) => r.status === 503);
    expect(busy).toHaveLength(7);
    expect(busy[0].body).toEqual({ error: 'The demo is busy. Please try again later.' });
    const { rows } = await pool.query<{ c: number }>(
      `SELECT (SELECT count(*) FROM demo_sessions)::int AS c,
              (SELECT count(*) FROM applications)::int AS apps`
    );
    expect(rows[0]).toEqual({ c: 200, apps: 200 }); // rejected ones leave nothing behind
  });

  it('returns 413 for a body over 10 KB', async () => {
    const s = await createSession();
    const send = (bytes: number) =>
      post('/events', s, { type: 'demo.event', payload: { x: 'x'.repeat(bytes) } });
    expect((await send(9 * 1024)).status).toBe(202);
    expect((await send(11 * 1024)).status).toBe(413);
  });

  it('caps a session at 100 events, even for concurrent publishes', async () => {
    const s = await createSession();
    const { application_id } = await sessionRow(s);
    // A type nobody subscribes to, so this creates no deliveries.
    await pool.query(
      `INSERT INTO events (application_id, type, payload)
       SELECT $1, 'filler', '{}' FROM generate_series(1, 95)`,
      [application_id]
    );
    const statuses = await Promise.all(
      Array.from({ length: 12 }, async () =>
        (await post('/events', s, { type: 'filler', payload: {} })).status
      )
    );
    expect(statuses.filter((c) => c === 202)).toHaveLength(5);
    expect(statuses.filter((c) => c === 429)).toHaveLength(7);
  });
});

describe('demo endpoint cap', () => {
  const createMany = (s: Session, n: number) =>
    Promise.all(
      Array.from({ length: n }, () =>
        post('/endpoints', s, { url: demoReceiverUrl(s.token), event_types: ['demo.event'] })
      )
    );
  const countEndpoints = async () =>
    (await pool.query<{ c: number }>('SELECT count(*)::int AS c FROM endpoints')).rows[0].c;

  it('allows 3 endpoints per session, even for concurrent requests', async () => {
    const s = await createSession(); // comes with the first endpoint
    const results = await createMany(s, 8);
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    const rejected = results.filter((r) => r.status === 429);
    expect(rejected).toHaveLength(6);
    expect(rejected[0].body).toEqual({ error: 'demo limit of 3 endpoints reached' });
    expect(await countEndpoints()).toBe(3);

    // The cap is per application, not global.
    expect((await createMany(await createSession(), 1))[0].status).toBe(201);
  });

  it('does not cap a non-demo application', async () => {
    const api_key = generateApiKey();
    await pool.query("INSERT INTO applications (name, api_key_hash) VALUES ('real', $1)", [
      hashApiKey(api_key),
    ]);
    const results = await createMany({ api_key, token: 'a'.repeat(64) }, 5);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
  });
});

describe('malformed JSON', () => {
  it.each([true, false])('returns 400 (DEMO_MODE %s)', async (demoMode) => {
    env.DEMO_MODE = demoMode;
    const res = await request(createApp())
      .post('/events')
      .set('content-type', 'application/json')
      .send('{"type": ');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid JSON' });
  });
});

describe('demo cleanup', () => {
  it('deletes only old demo applications', async () => {
    const age = (id: string, age: string) =>
      pool.query('UPDATE applications SET created_at = now() - $2::interval WHERE id = $1', [id, age]);
    const old = (await sessionRow(await createSession())).application_id;
    const recent = (await sessionRow(await createSession())).application_id;
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO applications (name, api_key_hash) VALUES ('demo', 'real') RETURNING id"
    );
    await age(old, '25 hours');
    await age(recent, '23 hours');
    await age(rows[0].id, '365 days');

    expect(await cleanupDemoApplications()).toBe(1);
    const left = await pool.query<{ id: string }>('SELECT id FROM applications');
    expect(left.rows.map((r) => r.id).sort()).toEqual([recent, rows[0].id].sort());
    expect((await pool.query('SELECT 1 FROM demo_sessions')).rows).toHaveLength(1);
  });

  it.each([
    [true, 0],
    [false, 1],
  ])('runs at scheduler startup only in demo mode (%s)', async (demoMode, remaining) => {
    const { application_id } = await sessionRow(await createSession());
    await pool.query("UPDATE applications SET created_at = now() - interval '25 hours' WHERE id = $1", [
      application_id,
    ]);
    env.DEMO_MODE = demoMode;
    await startScheduler().stop(); // stop() waits for the startup runs
    expect((await pool.query('SELECT 1 FROM applications')).rows).toHaveLength(remaining);
  });
});

describe('with DEMO_MODE false', () => {
  it('has no demo routes, and registration and body size are unchanged', async () => {
    const s = await createSession();
    env.DEMO_MODE = false;
    const app = createApp();
    expect((await request(app).get('/demo')).status).toBe(404);
    expect((await request(app).get('/')).status).toBe(404);
    expect((await request(app).post('/demo/sessions')).status).toBe(404);
    expect(
      (await request(app).put(`/demo/sessions/${s.token}/mode`).send({ mode: '500' })).status
    ).toBe(404);
    expect((await request(app).post(`/demo/receiver/${s.token}`)).status).toBe(404);

    const created = await request(app).post('/applications').send({ name: 'x' });
    expect(created.status).toBe(201);
    const big = await request(app)
      .post('/events')
      .set('authorization', `Bearer ${created.body.api_key}`)
      .send({ type: 't', payload: { x: 'x'.repeat(20 * 1024) } });
    expect(big.status).toBe(202);
  });
});

describe('as a real process', () => {
  it('refuses to start in demo mode without PUBLIC_BASE_URL', () => {
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/config/env.ts'], {
      env: { ...process.env, DEMO_MODE: 'true' },
      encoding: 'utf8',
    });
    expect(status).toBe(1);
    expect(stderr).toContain('PUBLIC_BASE_URL: required when DEMO_MODE is true');
  });

  // Windows can't deliver SIGTERM to a child process; CI runs this on Linux.
  it.skipIf(process.platform === 'win32')(
    'keeps its receiver up on SIGTERM until in-flight deliveries finish',
    async () => {
      await worker.close(); // only the child may deliver
      const s = await createSession();
      const { application_id, endpoint_id } = await sessionRow(s);

      const probe = createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const { port } = probe.address() as AddressInfo;
      probe.close();
      await once(probe, 'close');
      env.PUBLIC_BASE_URL = `http://127.0.0.1:${port}`;
      await pool.query('UPDATE endpoints SET url = $2 WHERE id = $1', [
        endpoint_id,
        demoReceiverUrl(s.token),
      ]);
      // A backlog, so the worker is busy when the signal arrives. Enqueued here, not
      // by the child's sweeper: shutdown waits for the sweep, which would let the
      // worker drain the backlog before it is told to stop.
      const { rows: deliveries } = await pool.query<{ id: string }>(
        `WITH e AS (
           INSERT INTO events (application_id, type, payload)
           SELECT $1, 'demo.event', '{}' FROM generate_series(1, 1000) RETURNING id
         )
         INSERT INTO deliveries (event_id, endpoint_id) SELECT id, $2 FROM e RETURNING id`,
        [application_id, endpoint_id]
      );
      await Promise.all(deliveries.map((d) => enqueueDelivery(d.id)));

      const child = spawn(process.execPath, ['--import', 'tsx', 'src/all.ts'], {
        env: {
          ...process.env,
          PORT: String(port),
          DEMO_MODE: 'true',
          PUBLIC_BASE_URL: env.PUBLIC_BASE_URL,
          SWEEP_BATCH: '1',
        },
        stdio: 'ignore',
      });
      try {
        await waitFor(
          async () => (await pool.query('SELECT 1 FROM delivery_attempts LIMIT 1')).rows.length > 0,
          { label: 'delivering', timeout: 15000, interval: 10 }
        );
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        expect((await exited)[0]).toBe(0);
      } finally {
        child.kill('SIGKILL');
      }

      const { rows } = await pool.query<{ status_code: number | null; c: number }>(
        'SELECT status_code, count(*)::int AS c FROM delivery_attempts GROUP BY 1'
      );
      // A refused connection would show up here as a null status code.
      expect(rows.map((r) => r.status_code)).toEqual([200]);
      expect(rows[0].c).toBeLessThan(1000); // i.e. it really was mid-backlog
    }
  );
});
