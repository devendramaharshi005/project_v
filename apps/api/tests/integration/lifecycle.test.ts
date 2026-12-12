import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../../src/database/client.js';
import { storage } from '../../src/modules/documents/storage.js';
import { setProvider } from '../../src/modules/rag/provider.js';
import { NO_READY_DOCUMENTS_ANSWER } from '../../src/modules/conversations/service.js';
import { runCleanupBatch } from '../../src/workers/cleanup.js';
import { claimJob, drainIngestionQueue, processJob } from '../../src/workers/ingestion.js';
import { ask, Client, fixture, resetDatabase, signedInClient, uploadAndIngest } from './helpers.js';
import { recordingProvider } from './recording-provider.js';

const NOTICE_Q = 'How many days written notice is required to terminate the agreement?';
let c: Client;

beforeEach(async () => {
  await resetDatabase();
  c = await signedInClient('life@example.com');
});
afterEach(() => {
  setProvider(undefined);
  vi.restoreAllMocks();
});

async function replace(id: string, name: string) {
  return c.upload(`/api/v1/documents/${id}/versions`, [{ name, data: await fixture(name) }], 'file');
}
const count = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0].n as number;

describe('version replacement', () => {
  it('30 days -> 60 days: old version is ineligible immediately, only the new value after activation', async () => {
    const id = (await uploadAndIngest(c, ['contract-v1.pdf']))['contract-v1.pdf']!;
    const first = await ask(c, NOTICE_Q);
    expect(first.res.body.assistantMessage.content).toContain('30 days');

    const rep = await replace(id, 'contract-v2.pdf');
    expect(rep.status).toBe(202);
    expect(rep.body.document).toMatchObject({ status: 'UPLOADED', activeVersionId: null, currentVersion: { versionNumber: 2 } });

    // Question during replacement: no old content is used.
    const rec = recordingProvider();
    setProvider(rec.provider);
    const during = await ask(c, NOTICE_Q);
    expect(during.res.body.assistantMessage.content).toBe(NO_READY_DOCUMENTS_ANSWER);
    expect(rec.everythingSent()).not.toContain('30 days');
    expect(await count("SELECT count(*)::int AS n FROM chunks c JOIN document_versions v ON v.id = c.version_id WHERE v.version_number = 1")).toBe(0);

    // The earlier answer is now stale and its source is unavailable.
    const history = (await c.get(`/api/v1/conversations/${first.conversationId}/messages`)).body.messages;
    expect(history[1]).toMatchObject({ sourceStatus: 'STALE' });
    expect(history[1].citations[0]).toMatchObject({ available: false, excerpt: null });
    // Stale preview of the superseded version is gone.
    const v1 = history[1].citations[0].versionId;
    expect((await c.get(`/api/v1/documents/${id}/file?versionId=${v1}`)).status).toBe(404);

    await drainIngestionQueue();
    const after = await ask(c, NOTICE_Q);
    expect(after.res.body.assistantMessage.content).toContain('60 days');
    expect(after.res.body.assistantMessage.content).not.toContain('30 days');
  });

  it('a failed replacement does not fall back to the old version', async () => {
    const id = (await uploadAndIngest(c, ['contract-v1.pdf']))['contract-v1.pdf']!;
    expect((await replace(id, 'corrupt.pdf')).status).toBe(202);
    await drainIngestionQueue();
    const doc = (await c.get(`/api/v1/documents/${id}`)).body.document;
    expect(doc).toMatchObject({ status: 'FAILED', activeVersionId: null });
    const { res } = await ask(c, NOTICE_Q);
    expect(res.body.assistantMessage.content).not.toContain('30 days');
  });

  it('concurrent replacements: only the latest intended version can activate', async () => {
    const id = (await uploadAndIngest(c, ['contract-v1.pdf']))['contract-v1.pdf']!;
    await replace(id, 'contract-v2.pdf');
    const v2Job = await claimJob(); // a worker starts on v2...
    await replace(id, 'handbook.pdf'); // ...while v3 is accepted
    await processJob(v2Job!); // v2 finishes late and must not activate
    let doc = (await c.get(`/api/v1/documents/${id}`)).body.document;
    expect(doc.activeVersionId).toBeNull();
    expect(doc.currentVersion.versionNumber).toBe(3);
    expect(await count("SELECT count(*)::int AS n FROM ingestion_jobs WHERE state = 'CANCELLED'")).toBe(1);

    await drainIngestionQueue();
    doc = (await c.get(`/api/v1/documents/${id}`)).body.document;
    expect(doc).toMatchObject({ status: 'READY', currentVersion: { versionNumber: 3 } });
    expect(doc.activeVersionId).toBe(doc.currentVersion.id);
    // Only the active version has searchable chunks.
    expect(await count('SELECT count(DISTINCT version_id)::int AS n FROM chunks')).toBe(1);
  });
});

describe('deletion', () => {
  it('removes evidence, previews, dependent (including mixed-source) answers and files', async () => {
    const ids = await uploadAndIngest(c, ['office-memo-a.pdf', 'office-memo-b.pdf']);
    setProvider(
      recordingProvider({
        generate: async ({ evidence }) =>
          JSON.stringify({
            answer: `Opening times differ [${evidence.map((e) => e.id).join(', ')}].`,
            insufficientEvidence: false,
            citations: evidence.map((e) => e.id),
          }),
      }).provider,
    );
    const mixed = await ask(c, 'When does the Lisbon office open?');
    expect(mixed.res.body.assistantMessage.citations.length).toBe(2);
    setProvider(undefined);

    const del = await c.del(`/api/v1/documents/${ids['office-memo-a.pdf']}`);
    expect(del.status).toBe(202);
    expect(del.body.document).toMatchObject({ status: 'DELETING', cleanupPending: true });
    expect((await c.get(`/api/v1/documents/${ids['office-memo-a.pdf']}/file`)).status).toBe(404);

    const history = (await c.get(`/api/v1/conversations/${mixed.conversationId}/messages`)).body.messages;
    expect(history[0].content).toBe('When does the Lisbon office open?'); // user-authored question kept
    expect(history[1]).toMatchObject({ content: null, sourceStatus: 'REMOVED', citations: [] });

    const rec = recordingProvider();
    setProvider(rec.provider);
    await ask(c, 'What time does the Lisbon office open at 8:00 AM?');
    expect(rec.everythingSent()).not.toContain('8:00 AM on weekdays and closes');

    await runCleanupBatch();
    expect((await c.get(`/api/v1/documents/${ids['office-memo-a.pdf']}`)).status).toBe(404);
    expect(await count('SELECT count(*)::int AS n FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.name = $1', ['office-memo-a.pdf'])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM cleanup_jobs')).toBe(0);
  });

  it('delete while processing: the in-flight worker cannot resurrect the document', async () => {
    const res = await c.upload('/api/v1/documents', [{ name: 'handbook.pdf', data: await fixture('handbook.pdf') }]);
    const id = res.body.results[0].document.id;
    const job = await claimJob();
    await c.del(`/api/v1/documents/${id}`);
    await processJob(job!);
    expect(await count('SELECT count(*)::int AS n FROM chunks')).toBe(0);
    await runCleanupBatch();
    expect((await c.get(`/api/v1/documents/${id}`)).status).toBe(404);
  });

  it('delete while generating: the answer is discarded, nothing stale is returned or stored', async () => {
    const id = (await uploadAndIngest(c, ['handbook.pdf']))['handbook.pdf']!;
    setProvider(
      recordingProvider({
        generate: async (req) => {
          await c.del(`/api/v1/documents/${id}`); // deletion lands mid-generation
          const { createMockProvider } = await import('../../src/modules/rag/mock-provider.js');
          return createMockProvider().generate(req);
        },
      }).provider,
    );
    const { res } = await ask(c, 'What is the monthly internet stipend?');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SOURCES_CHANGED');
    expect(await count('SELECT count(*)::int AS n FROM messages')).toBe(0);
  });

  it('storage cleanup failure is retried and stays visibly pending', async () => {
    const id = (await uploadAndIngest(c, ['handbook.pdf']))['handbook.pdf']!;
    await c.del(`/api/v1/documents/${id}`);
    const spy = vi.spyOn(storage, 'remove').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    expect(await runCleanupBatch()).toEqual({ removed: 0, failed: 1 });
    const pending = (await c.get('/api/v1/documents')).body.documents[0];
    expect(pending).toMatchObject({ id, status: 'DELETING', cleanupPending: true });
    expect((await pool.query('SELECT attempts, error FROM cleanup_jobs')).rows[0]).toMatchObject({ attempts: 1, error: 'File removal failed (EACCES)' });

    spy.mockRestore();
    expect(await runCleanupBatch()).toEqual({ removed: 0, failed: 0 }); // backoff not elapsed yet
    await pool.query('UPDATE cleanup_jobs SET next_attempt_at = now()');
    expect(await runCleanupBatch()).toEqual({ removed: 1, failed: 0 });
    expect((await c.get('/api/v1/documents')).body.documents).toEqual([]);
  });

  it('rejects replacement of a document that is being deleted (409)', async () => {
    const id = (await uploadAndIngest(c, ['handbook.pdf']))['handbook.pdf']!;
    vi.spyOn(storage, 'remove').mockRejectedValue(new Error('busy'));
    await c.del(`/api/v1/documents/${id}`);
    await runCleanupBatch();
    expect((await replace(id, 'contract-v1.pdf')).status).toBe(409);
  });
});
