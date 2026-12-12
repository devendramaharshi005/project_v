import { createHash } from 'node:crypto';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Request } from 'express';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';

/**
 * In-memory limits: correct for the single API instance this project runs.
 * A multi-instance deployment needs a shared store (documented limitation).
 *
 * The client IP arrives via X-Forwarded-For from the web tier, which a client
 * can forge unless a trusted reverse proxy overwrites it. So the limits that
 * matter for abuse are keyed on identities a client cannot rotate for free:
 * the target email (credential guessing) and the session (API usage).
 */
const ipKey = (req: Request) => `ip:${ipKeyGenerator(req.ip ?? 'unknown')}`;

/** Login/registration attempts are counted per normalized email, falling back to IP. */
export function authKey(req: Request): string {
  const email: unknown = req.body?.email;
  return typeof email === 'string' && email.trim() ? `email:${email.trim().toLowerCase().slice(0, 254)}` : ipKey(req);
}

/** API usage is counted per session cookie when present (hashed), otherwise per IP. */
export function apiKey(req: Request): string {
  const session: unknown = req.cookies?.di_session;
  return typeof session === 'string' && session
    ? `session:${createHash('sha256').update(session).digest('hex').slice(0, 32)}`
    : ipKey(req);
}

const limiter = (windowMs: number, limit: number, keyGenerator: (req: Request) => string) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    skip: () => env.NODE_ENV === 'test',
    handler: (_req, _res, next) => next(new HttpError(429, 'RATE_LIMITED', 'Too many requests. Try again later.')),
  });

export const authLimiter = limiter(15 * 60_000, env.AUTH_RATE_LIMIT_PER_15MIN, authKey);
export const apiLimiter = limiter(60_000, env.API_RATE_LIMIT_PER_MIN, apiKey);
/** Per-user limit for model-backed questions (cost and abuse control). */
export const askLimiter = limiter(60_000, env.ASK_RATE_LIMIT_PER_MIN, (req) => (req.user ? `user:${req.user.id}` : ipKey(req)));
