import { randomBytes } from 'crypto';
import { isIP } from 'net';
import express, { Router, type Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { env } from '../config/env';
import { asyncHandler } from '../lib/async-handler';
import { generateApiKey, generateSecret, hashApiKey } from '../lib/crypto';
import { pool, withTransaction } from '../lib/db';
import { demoReceiverUrl, hasDemoSessionRoom } from '../lib/demo';
import { verify } from '../lib/signing';
import { validateBody } from '../middleware/validate';
import { demoModeSchema } from '../schemas';
import { DEMO_PAGE } from './demo-page';

/**
 * Demo mode only (see app.ts): public visitors get a throwaway application whose
 * one endpoint is a receiver on this same server, and choose how it responds.
 */

const MINUTE_MS = 60_000;

/** Lets the page run its inline code and call this server, and nothing else. */
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Who a request counts against: the client's address, or its subnet for IPv6. */
function clientKey(req: Request): string {
  const header = env.CLIENT_IP_HEADER && req.headers[env.CLIENT_IP_HEADER];
  const ip = typeof header === 'string' && isIP(header) ? header : req.ip;
  return ipKeyGenerator(ip ?? '');
}

/** At most `limit` requests per IP per window. Counts are kept in this process. */
const perIp = (limit: number, windowMs: number) =>
  rateLimit({
    windowMs,
    limit,
    keyGenerator: clientKey,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'too many requests; try again later' },
  });

/**
 * POST /demo/receiver/:token — the webhook receiver. Mounted before express.json()
 * because the signature covers the raw bytes, and not rate-limited because its
 * caller is our own worker.
 */
export const demoReceiverRouter = Router();

demoReceiverRouter.post(
  '/demo/receiver/:token',
  express.raw({ type: () => true }),
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query<{ mode: string; secret: string }>(
      `SELECT s.mode, ep.secret
       FROM demo_sessions s JOIN endpoints ep ON ep.id = s.endpoint_id
       WHERE s.token = $1`,
      [req.params.token]
    );
    if (rows.length === 0) {
      res.status(404).json({ error: 'demo session not found' });
      return;
    }
    const { mode, secret } = rows[0];

    const valid = verify({
      secret,
      timestamp: req.header('x-webhook-timestamp') ?? '',
      signature: req.header('x-webhook-signature') ?? '',
      // Without a body, express.raw() leaves something other than a Buffer.
      body: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '',
      toleranceSec: env.SIGNATURE_TOLERANCE_SEC,
    });
    if (!valid) {
      res.status(401).json({ error: 'invalid signature' });
      return;
    }

    if (mode === 'timeout') {
      const timer = setTimeout(
        () => res.json({ received: true }),
        env.DELIVERY_TIMEOUT_MS + 2000
      );
      res.on('close', () => clearTimeout(timer)); // the worker gave up, as intended
      return;
    }
    res.status(Number(mode)).json({ received: mode === '200' });
  })
);

/** Everything else. Must be mounted before the regular routers it restricts. */
export function createDemoRouter(): Router {
  const router = Router();

  router.get('/', (_req, res) => res.redirect('/demo'));
  router.get('/demo', (_req, res) => {
    res.set('content-security-policy', PAGE_CSP).type('html').send(DEMO_PAGE);
  });

  router.post('/applications', (_req, res) => {
    res.status(403).json({ error: 'disabled in demo mode; use POST /demo/sessions' });
  });

  // These only count the request, then fall through to the regular routes.
  router.post('/endpoints', perIp(10, MINUTE_MS));
  router.post('/events', perIp(60, MINUTE_MS));
  router.post('/deliveries/:id/replay', perIp(30, MINUTE_MS));

  /** POST /demo/sessions — returns the API key and token ONCE. */
  router.post(
    '/demo/sessions',
    perIp(10, 60 * MINUTE_MS),
    asyncHandler(async (_req, res) => {
      const apiKey = generateApiKey();
      const token = randomBytes(32).toString('hex');

      const created = await withTransaction(async (client) => {
        if (!(await hasDemoSessionRoom(client))) return false;
        const application = await client.query<{ id: string }>(
          "INSERT INTO applications (name, api_key_hash) VALUES ('demo', $1) RETURNING id",
          [hashApiKey(apiKey)]
        );
        const endpoint = await client.query<{ id: string }>(
          `INSERT INTO endpoints (application_id, url, secret, event_types)
           VALUES ($1, $2, $3, ARRAY['demo.event'])
           RETURNING id`,
          [application.rows[0].id, demoReceiverUrl(token), generateSecret()]
        );
        await client.query(
          'INSERT INTO demo_sessions (token, application_id, endpoint_id) VALUES ($1, $2, $3)',
          [token, application.rows[0].id, endpoint.rows[0].id]
        );
        return true;
      });
      if (!created) {
        res.status(503).json({ error: 'The demo is busy. Please try again later.' });
        return;
      }

      res.status(201).json({ api_key: apiKey, token });
    })
  );

  /** PUT /demo/sessions/:token/mode — choose how the receiver responds. */
  router.put(
    '/demo/sessions/:token/mode',
    perIp(30, MINUTE_MS),
    validateBody(demoModeSchema),
    asyncHandler(async (req, res) => {
      const { mode } = req.body as { mode: string };
      const { rowCount } = await pool.query('UPDATE demo_sessions SET mode = $2 WHERE token = $1', [
        req.params.token,
        mode,
      ]);
      if (rowCount === 0) {
        res.status(404).json({ error: 'demo session not found' });
        return;
      }
      res.json({ mode });
    })
  );

  return router;
}
