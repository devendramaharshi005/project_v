import { beforeEach, describe, expect, it } from 'vitest';
import { app, Client, resetDatabase } from './helpers.js';
import request from 'supertest';

beforeEach(resetDatabase);

describe('auth', () => {
  it('registers, reads the current user, logs out and revokes the session', async () => {
    const c = new Client();
    const reg = await c.post('/api/v1/auth/register', { email: '  Alice@Example.COM ', password: 'correct horse battery' });
    expect(reg.status).toBe(201);
    expect(reg.body.user.email).toBe('alice@example.com');
    expect(reg.body.user.passwordHash).toBeUndefined();
    const cookie = ([] as string[]).concat(reg.headers['set-cookie'] ?? []).find((x) => x.startsWith('di_session='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    expect((await c.get('/api/v1/auth/me')).body.user.email).toBe('alice@example.com');
    expect((await c.post('/api/v1/auth/logout')).status).toBe(204);
    expect((await c.get('/api/v1/auth/me')).status).toBe(401);

    // Replaying the old token after logout is rejected (server-side revocation).
    const replay = await request(app).get('/api/v1/auth/me').set('Cookie', cookie.split(';')[0]!);
    expect(replay.status).toBe(401);
  });

  it('logs in with a normalized email and rejects bad credentials uniformly', async () => {
    await new Client().post('/api/v1/auth/register', { email: 'bob@example.com', password: 'correct horse battery' });
    const c = new Client();
    expect((await c.post('/api/v1/auth/login', { email: 'BOB@example.com', password: 'correct horse battery' })).status).toBe(200);
    const wrong = await new Client().post('/api/v1/auth/login', { email: 'bob@example.com', password: 'wrong password!' });
    const unknown = await new Client().post('/api/v1/auth/login', { email: 'nobody@example.com', password: 'wrong password!' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.message).toBe('Invalid credential');
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('rejects duplicate emails, invalid input and missing CSRF tokens', async () => {
    const c = new Client();
    await c.post('/api/v1/auth/register', { email: 'carol@example.com', password: 'correct horse battery' });
    expect((await c.post('/api/v1/auth/register', { email: 'CAROL@example.com', password: 'another password' })).status).toBe(409);
    const bad = await c.post('/api/v1/auth/register', { email: 'not-an-email', password: 'short' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');

    const noCsrf = await request(app).post('/api/v1/auth/login').send({ email: 'carol@example.com', password: 'correct horse battery' });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
    const crossOrigin = await c.agent
      .post('/api/v1/auth/login')
      .set('x-csrf-token', c.csrf)
      .set('Origin', 'https://evil.example')
      .send({ email: 'carol@example.com', password: 'correct horse battery' });
    expect(crossOrigin.status).toBe(403);
  });

  it('protects APIs and exposes a non-sensitive health check', async () => {
    expect((await request(app).get('/api/v1/documents')).status).toBe(401);
    expect((await request(app).get('/api/v1/conversations')).status).toBe(401);
    const health = await request(app).get('/api/v1/health');
    expect(health.body).toEqual({ status: 'ok', database: 'ok' });
  });
});
