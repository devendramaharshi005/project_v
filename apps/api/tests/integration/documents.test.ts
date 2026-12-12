import { beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/database/client.js';
import { drainIngestionQueue } from '../../src/workers/ingestion.js';
import { Client, fixture, resetDatabase, signedInClient, uploadAndIngest } from './helpers.js';

let c: Client;
beforeEach(async () => {
  await resetDatabase();
  c = await signedInClient('docs@example.com');
});

describe('documents', () => {
  it('accepts a PDF with 202, processes it durably and serves it privately', async () => {
    const res = await c.upload('/api/v1/documents', [{ name: '../../secret/handbook.pdf', data: await fixture('handbook.pdf') }]);
    expect(res.status).toBe(202);
    const [result] = res.body.results;
    expect(result.outcome).toBe('accepted');
    expect(result.document.name).toBe('handbook.pdf');
    expect(result.document.status).toBe('UPLOADED');

    expect(await drainIngestionQueue()).toBe(1);
    const doc = (await c.get(`/api/v1/documents/${result.document.id}`)).body.document;
    expect(doc.status).toBe('READY');
    expect(doc.currentVersion).toMatchObject({ versionNumber: 1, status: 'READY', pageCount: 3 });

    const file = await c.get(`/api/v1/documents/${doc.id}/file`);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.headers['cache-control']).toBe('private, no-store');

    const { rows } = await pool.query('SELECT storage_key FROM document_versions');
    expect(rows[0].storage_key).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    expect((await c.get('/api/v1/documents')).body.documents).toHaveLength(1);
  });

  it('rejects non-PDF content regardless of extension', async () => {
    const res = await c.upload('/api/v1/documents', [{ name: 'fake.pdf', data: await fixture('not-a-pdf.pdf') }]);
    expect(res.status).toBe(400);
    expect(res.body.results[0]).toMatchObject({ outcome: 'rejected', code: 'UNSUPPORTED_FILE' });
    expect((await pool.query('SELECT count(*)::int AS n FROM documents')).rows[0].n).toBe(0);
  });

  it('rejects oversized uploads with 413', async () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(3 * 1024 * 1024, 32)]);
    const res = await c.upload('/api/v1/documents', [{ name: 'big.pdf', data: big }]);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('FILE_TOO_LARGE');
  });

  it.each(['/api/v1/documents', '/api/v1/documents/check'])('rejects more than 5 files at %s with 413', async (path) => {
    const data = await fixture('handbook.pdf');
    const files = Array.from({ length: 6 }, (_, i) => ({ name: `doc-${i}.pdf`, data }));
    const res = await c.upload(path, files);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('TOO_MANY_FILES');
  });

  it('marks corrupt and scanned PDFs FAILED with clear errors and allows retry', async () => {
    const ids = await uploadAndIngest(c, ['corrupt.pdf', 'scanned.pdf']);
    const corrupt = (await c.get(`/api/v1/documents/${ids['corrupt.pdf']}`)).body.document;
    const scanned = (await c.get(`/api/v1/documents/${ids['scanned.pdf']}`)).body.document;
    expect(corrupt.status).toBe('FAILED');
    expect(corrupt.currentVersion.error).toMatch(/corrupt|not a valid PDF/i);
    expect(scanned.status).toBe('FAILED');
    expect(scanned.currentVersion.error).toMatch(/no extractable text/i);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM chunks');
    expect(rows[0].n).toBe(0);

    const retry = await c.post(`/api/v1/documents/${ids['scanned.pdf']}/retry`);
    expect(retry.status).toBe(202);
    expect(retry.body.document.status).toBe('UPLOADED');
    expect((await c.post(`/api/v1/documents/${ids['scanned.pdf']}/retry`)).status).toBe(409);
    await drainIngestionQueue();
    expect((await c.get(`/api/v1/documents/${ids['scanned.pdf']}`)).body.document.status).toBe('FAILED');
  });

  it('flags duplicates within the same user only', async () => {
    await uploadAndIngest(c, ['handbook.pdf']);
    const again = await c.upload('/api/v1/documents', [{ name: 'copy.pdf', data: await fixture('handbook.pdf') }]);
    expect(again.body.results[0].outcome).toBe('duplicate');

    const other = await signedInClient('other@example.com');
    const theirs = await other.upload('/api/v1/documents', [{ name: 'handbook.pdf', data: await fixture('handbook.pdf') }]);
    expect(theirs.body.results[0].outcome).toBe('accepted');
  });

  it('retries transient provider failures with bounded attempts and no partial content', async () => {
    const { setProvider } = await import('../../src/modules/rag/provider.js');
    const { createMockProvider } = await import('../../src/modules/rag/mock-provider.js');
    setProvider({ ...createMockProvider(), name: 'failing', embed: async () => Promise.reject(new Error('503 upstream')) });
    try {
      const res = await c.upload('/api/v1/documents', [{ name: 'handbook.pdf', data: await fixture('handbook.pdf') }]);
      const id = res.body.results[0].document.id;
      await drainIngestionQueue(); // attempt 1 fails -> requeued with backoff
      let job = (await pool.query('SELECT state, attempts FROM ingestion_jobs')).rows[0];
      expect(job).toMatchObject({ state: 'QUEUED', attempts: 1 });
      await pool.query('UPDATE ingestion_jobs SET next_attempt_at = now()');
      await drainIngestionQueue(); // attempt 2 (max) fails -> FAILED
      job = (await pool.query('SELECT state, attempts FROM ingestion_jobs')).rows[0];
      expect(job).toMatchObject({ state: 'FAILED', attempts: 2 });
      const doc = (await c.get(`/api/v1/documents/${id}`)).body.document;
      expect(doc.status).toBe('FAILED');
      expect(doc.currentVersion.error).not.toMatch(/503|upstream/); // sanitized
      expect((await pool.query('SELECT count(*)::int AS n FROM chunks')).rows[0].n).toBe(0);
    } finally {
      setProvider(undefined);
    }
  });

  it('recovers a job whose worker died (expired lease)', async () => {
    const { claimJob, processJob } = await import('../../src/workers/ingestion.js');
    const res = await c.upload('/api/v1/documents', [{ name: 'handbook.pdf', data: await fixture('handbook.pdf') }]);
    const crashed = await claimJob(); // claimed, then the "worker" dies without finishing
    expect(crashed).not.toBeNull();
    expect(await claimJob()).toBeNull(); // lease still held
    await pool.query("UPDATE ingestion_jobs SET lease_expires_at = now() - interval '1 second'");
    const resumed = await claimJob();
    expect(resumed?.attempts).toBe(2);
    await processJob(resumed!);
    // The stale claim cannot overwrite the successful one.
    await processJob(crashed!);
    const doc = (await c.get(`/api/v1/documents/${res.body.results[0].document.id}`)).body.document;
    expect(doc.status).toBe('READY');
    expect((await pool.query("SELECT state FROM ingestion_jobs")).rows[0].state).toBe('SUCCEEDED');
  });

  it('pre-checks uploads for exact duplicates and similar content versions within the same user', async () => {
    const ids = await uploadAndIngest(c, ['contract-v1.pdf']);
    const checkRes = await c.upload('/api/v1/documents/check', [
      { name: 'contract-copy.pdf', data: await fixture('contract-v1.pdf') },
      { name: 'contract-revised.pdf', data: await fixture('contract-v2.pdf') },
      { name: 'pricing-table.pdf', data: await fixture('pricing-table.pdf') },
    ]);
    expect(checkRes.status).toBe(200);
    const [exact, similar, fresh] = checkRes.body.results;
    expect(exact).toMatchObject({ outcome: 'exact_duplicate', existingDocumentId: ids['contract-v1.pdf'] });
    expect(similar).toMatchObject({ outcome: 'similar_match' });
    expect(similar.candidates[0]).toMatchObject({ documentId: ids['contract-v1.pdf'], versionNumber: 1 });
    expect(similar.candidates[0].similarity).toBeGreaterThan(0.4);
    expect(similar.candidates[0].diffPreview.length).toBeGreaterThan(0);
    expect(fresh).toMatchObject({ outcome: 'new' });

    const other = await signedInClient('other-check@example.com');
    const otherCheck = await other.upload('/api/v1/documents/check', [
      { name: 'contract-v2.pdf', data: await fixture('contract-v2.pdf') },
    ]);
    expect(otherCheck.status).toBe(200);
    expect(otherCheck.body.results[0].outcome).toBe('new');
  });
});
