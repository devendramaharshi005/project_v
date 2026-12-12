import { Router, type Response } from 'express';
import { credentialsSchema } from '@di/shared';
import { env } from '../../config/env.js';
import { db, schema } from '../../database/client.js';
import { eq } from 'drizzle-orm';
import { requireAuth } from '../../middleware/auth.js';
import { authLimiter } from '../../middleware/rate-limit.js';
import { authenticate, createSession, register, revokeSession, SESSION_COOKIE, toUser } from './service.js';

export const authRouter = Router();

function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.COOKIE_SECURE,
    path: '/',
    expires: expiresAt,
  });
}

authRouter.post('/register', authLimiter, async (req, res) => {
  const input = credentialsSchema.parse(req.body);
  const user = await register(input);
  const { token, expiresAt } = await createSession(user.id);
  setSessionCookie(res, token, expiresAt);
  res.status(201).json({ user: toUser(user) });
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const input = credentialsSchema.parse(req.body);
  const user = await authenticate(input);
  const { token, expiresAt } = await createSession(user.id);
  setSessionCookie(res, token, expiresAt);
  res.json({ user: toUser(user) });
});

authRouter.post('/logout', requireAuth, async (req, res) => {
  await revokeSession(req.user!.sessionId);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.status(204).end();
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, req.user!.id)).limit(1);
  res.json({ user: toUser(row!) });
});
