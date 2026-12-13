import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import authRouter from './routes/auth.js';
import tripsRouter from './routes/trips.js';
import votesRouter from './routes/votes.js';
import notificationsRouter from './routes/notifications.js';
import geocodeRouter from './routes/geocode.js';
import nearbyRouter from './routes/nearby.js';
import { healthRouter } from './routes/health.js';
import { apiRateLimiter } from './middleware/rate-limit.js';
import { env } from './config/env.js';

/**
 * Builds the Express application with security headers, shared CORS policy,
 * proxy trust, health routes (unthrottled), and API routers.
 */
export function createApp(): Express {
  const app = express();

  app.set('trust proxy', env.TRUST_PROXY);

  app.use(helmet());
  app.use((_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });

  app.use(
    cors({
      origin: env.CORS_ORIGINS || '*',
      credentials: !!env.CORS_ORIGINS,
    })
  );

  app.use(express.json());

  // Mount health endpoints before apiRateLimiter so readiness/liveness probes
  // are never throttled behind shared NATs or cold-start polling.
  app.use('/api/health', healthRouter);

  // General API rate limiter
  app.use('/api', apiRateLimiter);

  // Routes — auth handlers manage their own specific rate limiters
  app.use('/api/auth', authRouter);
  app.use('/api/trips', tripsRouter);
  app.use('/api/votes', votesRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/geocode', geocodeRouter);
  app.use('/api/nearby', nearbyRouter);

  // Handle malformed JSON bodies cleanly without leaking internals
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({
        code: 'VALIDATION_ERROR',
        message: 'Invalid JSON request body',
      });
      return;
    }
    next(err);
  });

  return app;
}
