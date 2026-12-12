import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { CSRF_COOKIE, CSRF_HEADER } from '@di/shared';
import { createApp } from '../../src/app.js';
import { pool } from '../../src/database/client.js';
import { ensureStorageDirs } from '../../src/modules/documents/storage.js';
import { drainIngestionQueue } from '../../src/workers/ingestion.js';

export const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../fixtures');
export const fixture = (name: string) => readFile(path.join(FIXTURES, name));

export const app = createApp();

export async function resetDatabase() {
  await ensureStorageDirs();
  await pool.query(
    'TRUNCATE users, sessions, documents, document_versions, chunks, ingestion_jobs, cleanup_jobs, conversations, messages, message_sources CASCADE',
  );
}

/** A supertest agent that keeps cookies and sends the CSRF header like the web client does. */
export class Client {
  readonly agent: ReturnType<typeof request.agent>;
  csrf = '';
  constructor() {
    this.agent = request.agent(app);
  }
  private async ensureCsrf() {
    if (this.csrf) return;
    // Any GET under /api/v1 mints the CSRF cookie (this one returns 401 when signed out).
    const res = await this.agent.get('/api/v1/auth/me');
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${CSRF_COOKIE}=`));
    this.csrf = cookie!.split(';')[0]!.split('=')[1]!;
  }
  async get(url: string) {
    await this.ensureCsrf();
    return this.agent.get(url);
  }
  async post(url: string, body?: object) {
    await this.ensureCsrf();
    return this.agent.post(url).set(CSRF_HEADER, this.csrf).send(body);
  }
  async del(url: string) {
    await this.ensureCsrf();
    return this.agent.delete(url).set(CSRF_HEADER, this.csrf);
  }
  async upload(url: string, files: { name: string; data: Buffer }[], field = 'files') {
    await this.ensureCsrf();
    let req = this.agent.post(url).set(CSRF_HEADER, this.csrf);
    for (const f of files) req = req.attach(field, f.data, { filename: f.name, contentType: 'application/pdf' });
    return req;
  }
}

export async function signedInClient(email: string, password = 'correct horse battery') {
  const c = new Client();
  const res = await c.post('/api/v1/auth/register', { email, password });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return c;
}

/** Uploads fixtures in batches up to 5 and processes them synchronously; returns document ids by fixture name. */
export async function uploadAndIngest(c: Client, names: string[]) {
  const ids: Record<string, string> = {};
  for (let i = 0; i < names.length; i += 5) {
    const batch = names.slice(i, i + 5);
    const files = await Promise.all(batch.map(async (name) => ({ name, data: await fixture(name) })));
    const res = await c.upload('/api/v1/documents', files);
    if (res.status !== 202) throw new Error(`upload failed: ${res.status} ${JSON.stringify(res.body)}`);
    for (const r of res.body.results) if (r.outcome === 'accepted') ids[r.filename] = r.document.id;
  }
  await drainIngestionQueue();
  return ids;
}

export async function ask(c: Client, question: string, documentIds?: string[]) {
  const convo = await c.post('/api/v1/conversations', {});
  const res = await c.post(`/api/v1/conversations/${convo.body.conversation.id}/messages`, { question, documentIds });
  return { conversationId: convo.body.conversation.id as string, res };
}
