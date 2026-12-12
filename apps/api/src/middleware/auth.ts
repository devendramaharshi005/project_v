import type { NextFunction, Request, Response } from 'express';
import { HttpError } from '../lib/errors.js';
import { resolveSession, SESSION_COOKIE } from '../modules/auth/service.js';

/** Identity comes only from the verified session cookie, never from request fields. */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token: unknown = req.cookies?.[SESSION_COOKIE];
  const session = typeof token === 'string' && token.length < 4096 ? await resolveSession(token) : null;
  if (!session) return next(new HttpError(401, 'UNAUTHENTICATED', 'Please sign in'));
  req.user = { id: session.id, email: session.email, sessionId: session.sessionId };
  next();
}
