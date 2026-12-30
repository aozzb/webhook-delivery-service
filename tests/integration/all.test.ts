import { describe, it, expect, afterAll, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import { createServer, type Server } from 'http';
import { connect, createServer as createTcpServer, type AddressInfo } from 'net';
import request from 'supertest';
import { createApp } from '../../src/app';
import { redis } from '../../src/lib/redis';
import { startReceiver, type TestReceiver } from '../helpers/receiver';
import { truncateAll, closeResources, deliveryStatus, attemptCount } from '../helpers/db';
import { waitFor } from '../helpers/wait';

let children: ChildProcess[] = [];
let receiver: TestReceiver;

beforeEach(async () => {
  await truncateAll();
  receiver = await startReceiver();
});
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  children = [];
  await receiver.close();
});
afterAll(closeResources);

async function freePort(): Promise<number> {
  const server = createTcpServer().listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** Run the real src/all.ts. It inherits the test database, Redis and clock settings. */
function spawnAll(port: number, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/all.ts'], {
    env: { ...process.env, PORT: String(port), LOG_LEVEL: 'info', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  return { child, output: () => output };
}

async function startAll(env: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  const { child, output } = spawnAll(port, env);
  const base = `http://127.0.0.1:${port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`all.ts exited early:\n${output()}`);
      return (await fetch(`${base}/health`).catch(() => undefined))?.status === 200;
    },
    { label: 'healthy', timeout: 15000 }
  );
  return { child, output, base, port };
}

/** Register an app and endpoint, then publish one event. `api` is a base URL or an app. */
async function publish(api: Parameters<typeof request>[0], url: string): Promise<string> {
  const key = (await request(api).post('/applications').send({ name: 'all' })).body.api_key;
  const auth = { authorization: `Bearer ${key}` };
  const ep = await request(api).post('/endpoints').set(auth).send({ url, event_types: ['t'] });
  receiver.setSecret(ep.body.secret);
  const res = await request(api).post('/events').set(auth).send({ type: 't', payload: { n: 1 } });
  expect(res.status).toBe(202);
  return res.body.event_id as string;
}

const untilSucceeded = (eventId: string) =>
  waitFor(async () => (await deliveryStatus(eventId)) === 'succeeded', { label: 'succeeded' });

describe('src/all.ts as a real process', () => {
  it('serves /health and delivers a published event', async () => {
    const { base } = await startAll(); // resolves once /health returns 200
    const eventId = await publish(base, receiver.url);
    await untilSucceeded(eventId);
    expect(receiver.received.map((r) => r.id)).toEqual([eventId]);
  });

  it('recovers a due pending row with no job at startup', async () => {
    // Publish in this process, where no worker runs, then lose the job.
    const eventId = await publish(createApp(), receiver.url);
    await redis.flushdb();

    // An interval this long proves it was the startup sweep.
    await startAll({ SWEEP_INTERVAL_MS: '600000' });
    await untilSucceeded(eventId);
  });

  it('logs an error and exits with code 1 when the port is taken', async () => {
    const blocker = createTcpServer().listen(0);
    await once(blocker, 'listening');
    try {
      const { child, output } = spawnAll((blocker.address() as AddressInfo).port);
      const [code] = await once(child, 'close');
      expect(code).toBe(1);
      expect(output()).toContain('EADDRINUSE');
      expect(output()).toContain('failed to start');
    } finally {
      blocker.close();
    }
  });

  // Windows can't deliver SIGTERM to a child process; CI runs this on Linux.
  it.skipIf(process.platform === 'win32')(
    'finishes an in-flight delivery on SIGTERM and exits with code 0',
    async () => {
      let posts = 0;
      const slow: Server = createServer((req, res) => {
        posts++;
        req.resume();
        setTimeout(() => res.end('ok'), 1500);
      }).listen(0, '127.0.0.1');
      await once(slow, 'listening');
      try {
        const { child, base, port, output } = await startAll({ DELIVERY_TIMEOUT_MS: '8000' });
        const eventId = await publish(
          base,
          `http://127.0.0.1:${(slow.address() as AddressInfo).port}/hook`
        );
        await waitFor(async () => posts === 1, { label: 'POST in flight' });
        expect(await deliveryStatus(eventId)).toBe('pending');

        // Neither an idle keep-alive connection nor one that never sent a request
        // may hold up shutdown.
        await (await fetch(`${base}/health`)).text();
        const silent = connect(port, '127.0.0.1');
        silent.on('error', () => undefined);
        await once(silent, 'connect');

        const signalledAt = Date.now();
        child.kill('SIGTERM');
        child.kill('SIGTERM'); // repeated signals are ignored
        const [code] = await once(child, 'exit');

        expect(code, output()).toBe(0);
        expect(Date.now() - signalledAt).toBeLessThan(5000);
        expect(await deliveryStatus(eventId)).toBe('succeeded');
        expect(await attemptCount(eventId)).toBe(1);
        expect(posts).toBe(1);
      } finally {
        slow.closeAllConnections();
        slow.close();
      }
    }
  );
});
