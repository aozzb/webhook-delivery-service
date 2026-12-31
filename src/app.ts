import express, { type ErrorRequestHandler } from 'express';
import pinoHttp from 'pino-http';
import { env } from './config/env';
import { hideDemoToken } from './lib/demo';
import { logger } from './lib/logger';
import { healthRouter } from './routes/health';
import { applicationsRouter } from './routes/applications';
import { endpointsRouter } from './routes/endpoints';
import { eventsRouter } from './routes/events';
import { deliveriesRouter } from './routes/deliveries';
import { metricsRouter } from './routes/metrics';
import { dashboardRouter } from './routes/dashboard';
import { createDemoRouter, demoReceiverRouter } from './routes/demo';

/** pino-http request serializer for demo mode. */
function logDemoRequest<T extends { url: string }>(req: T): T {
  req.url = hideDemoToken(req.url);
  return req;
}

/**
 * Builds the Express app. Kept separate from server startup so tests can import
 * the app without binding a port.
 */
export function createApp() {
  const app = express();
  const demo = env.DEMO_MODE;

  // Request logging with the shared (redacting) logger.
  app.use(pinoHttp(demo ? { logger, serializers: { req: logDemoRequest } } : { logger }));
  if (demo) {
    // Exactly one reverse proxy in front, so req.ip is the visitor, not the proxy.
    app.set('trust proxy', 1);
    app.use(demoReceiverRouter); // needs the raw body, so before express.json()
  }
  app.use(express.json(demo ? { limit: '10kb' } : undefined));

  if (demo) app.use(createDemoRouter()); // before the routes it restricts
  app.use(healthRouter);
  app.use(applicationsRouter);
  app.use(endpointsRouter);
  app.use(eventsRouter);
  app.use(deliveriesRouter);
  app.use(metricsRouter);
  app.use(dashboardRouter);

  // Centralized error handler: log the real error, return a generic message.
  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    if (demo && err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'request body too large' });
      return;
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid JSON' });
      return;
    }
    logger.error({ err }, 'unhandled request error');
    res.status(500).json({ error: 'internal server error' });
  };
  app.use(errorHandler);

  return app;
}
