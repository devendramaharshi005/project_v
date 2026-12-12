import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { CSRF_COOKIE, CSRF_HEADER } from '@di/shared';
import { appOrigins, env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence in depth for cookie-authenticated requests:
 *  1. Session cookie is SameSite=Lax + HttpOnly.
 *  2. Double-submit token: a readable cookie whose value must be echoed in a header
 *     on every state-changing request (cross-site pages cannot read the cookie).
 *  3. If the browser sends an Origin header it must be an allowed app origin.
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  let token: unknown = req.cookies?.[CSRF_COOKIE];
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    token = randomBytes(32).toString('hex');
    res.cookie(CSRF_COOKIE, token, {
      httpOnly: false,
      sameSite: 'strict',
      secure: env.COOKIE_SECURE,
      path: '/',
    });
    // The fresh token can only be valid for later requests.
    if (!SAFE_METHODS.has(req.method)) return next(new HttpError(403, 'CSRF_FAILED', 'Missing CSRF token. Reload and retry.'));
  }
  if (SAFE_METHODS.has(req.method)) return next();

  const origin = req.header('origin');
  if (origin && !appOrigins.includes(origin)) {
    return next(new HttpError(403, 'CSRF_FAILED', 'Request origin not allowed'));
  }
  const header = req.header(CSRF_HEADER) ?? '';
  const a = Buffer.from(header);
  const b = Buffer.from(token as string);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return next(new HttpError(403, 'CSRF_FAILED', 'Invalid CSRF token. Reload and retry.'));
  }
  next();
}
