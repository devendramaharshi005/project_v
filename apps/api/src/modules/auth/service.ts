import { hash, verify } from '@node-rs/argon2';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { SignJWT, jwtVerify } from 'jose';
import type { Credentials, User } from '@di/shared';
import { env } from '../../config/env.js';
import { db, schema } from '../../database/client.js';
import { HttpError } from '../../lib/errors.js';

const secret = new TextEncoder().encode(env.SESSION_SECRET);
const ISSUER = 'document-intelligence';
const ARGON2ID = 2; // @node-rs/argon2 Algorithm.Argon2id (const enum, not importable under isolatedModules)
const ARGON_OPTS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
// Verified against when the email is unknown, so login timing does not reveal registered emails.
const DUMMY_HASH = await hash('timing-equalizer-not-a-password', ARGON_OPTS);

export const SESSION_COOKIE = 'di_session';

export function toUser(row: { id: string; email: string; createdAt: Date }): User {
  return { id: row.id, email: row.email, createdAt: row.createdAt.toISOString() };
}

export async function register({ email, password }: Credentials) {
  const passwordHash = await hash(password, ARGON_OPTS);
  const [row] = await db
    .insert(schema.users)
    .values({ email, passwordHash })
    .onConflictDoNothing({ target: schema.users.email })
    .returning();
  if (!row) throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
  return row;
}

export async function authenticate({ email, password }: Credentials) {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
  const ok = await verify(row?.passwordHash ?? DUMMY_HASH, password).catch(() => false);
  if (!row || !ok) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid credential');
  return row;
}

/** Creates a server-side session row and returns a signed JWT that references it. */
export async function createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3_600_000);
  const [session] = await db.insert(schema.sessions).values({ userId, expiresAt }).returning({ id: schema.sessions.id });
  const token = await new SignJWT({ sid: session!.id })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(secret);
  return { token, expiresAt };
}

/** Verifies signature and expiry, then checks the session is still live in the database (revocation). */
export async function resolveSession(token: string) {
  let sid: unknown;
  let sub: string | undefined;
  try {
    const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, algorithms: ['HS256'] });
    sid = payload.sid;
    sub = payload.sub;
  } catch {
    return null;
  }
  if (typeof sid !== 'string' || !sub) return null;
  const [row] = await db
    .select({ sessionId: schema.sessions.id, id: schema.users.id, email: schema.users.email })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(
      and(
        eq(schema.sessions.id, sid),
        eq(schema.sessions.userId, sub),
        isNull(schema.sessions.revokedAt),
        gt(schema.sessions.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function revokeSession(sessionId: string) {
  await db.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, sessionId));
}
