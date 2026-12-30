import { createApp } from './app';
import { env } from './config/env';
import { logger } from './lib/logger';

/**
 * Start the HTTP API. Resolves once the port is bound, rejects if it can't be.
 * stop() only stops the HTTP server; the caller owns Redis, Postgres and exit.
 */
export async function startApi(): Promise<{ stop: () => Promise<void> }> {
  const server = createApp().listen(env.PORT);

  let stopping = false;
  let activeRequests = 0;
  // server.close() waits for every open connection, including ones that go idle
  // after the call or never sent a request. Only requests are worth waiting for,
  // so once none are left, drop the remaining connections.
  const closeIfDrained = () => {
    if (stopping && activeRequests === 0) server.closeAllConnections();
  };
  server.on('request', (_req, res) => {
    activeRequests++;
    res.once('close', () => {
      activeRequests--;
      closeIfDrained();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      server.off('error', reject);
      resolve();
    });
  });
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');

  return {
    stop: () =>
      new Promise<void>((resolve) => {
        stopping = true;
        server.close(() => resolve());
        closeIfDrained();
      }),
  };
}
