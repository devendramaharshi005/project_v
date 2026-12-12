import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../config/logger.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      user?: { id: string; email: string; sessionId: string };
    }
  }
}

/** Assigns a request id and logs method, route, status and duration (never bodies). */
export function requestContext(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  req.requestId = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader('x-request-id', req.requestId);
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    logger.info(
      {
        requestId: req.requestId,
        method: req.method,
        path: req.baseUrl + (req.route?.path ?? req.path.replace(/[0-9a-f-]{36}/gi, ':id')),
        status: res.statusCode,
        durationMs: Math.round(durationMs),
        userId: req.user?.id,
      },
      'request',
    );
  });
  next();
}
