import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { pool } from './database/client.js';
import { csrfProtection } from './middleware/csrf.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { apiLimiter } from './middleware/rate-limit.js';
import { requestContext } from './middleware/request-context.js';
import { authRouter } from './modules/auth/routes.js';
import { conversationsRouter } from './modules/conversations/routes.js';
import { documentsRouter } from './modules/documents/routes.js';

/**
 * The API is served same-origin behind the Next.js app (/api/v1 is proxied), so
 * no CORS headers are emitted: cross-origin browser reads are denied by default.
 */
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(helmet());
  app.use(requestContext);

  const api = express.Router();
  api.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', database: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable', database: 'unreachable' });
    }
  });
  api.use(cookieParser());
  api.use(express.json({ limit: '32kb' }));
  api.use(csrfProtection);
  api.use(apiLimiter);
  api.use('/auth', authRouter);
  api.use('/documents', documentsRouter);
  api.use('/conversations', conversationsRouter);

  app.use('/api/v1', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
