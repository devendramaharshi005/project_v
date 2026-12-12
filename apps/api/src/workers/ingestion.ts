import { and, eq, sql } from 'drizzle-orm';
import { env, useLocalEmbeddings } from '../config/env.js';
import { logger } from '../config/logger.js';
import { db, pool, schema } from '../database/client.js';
import { errorSummary } from '../middleware/errors.js';
import { storage } from '../modules/documents/storage.js';
import { iterateChunks, type Chunk } from '../modules/rag/chunker.js';
import { embedTexts } from '../modules/rag/embeddings.js';
import { parsePdf, PdfProcessingError } from '../modules/rag/parser.js';

const { documents, documentVersions: versions, ingestionJobs, chunks } = schema;

interface ClaimedJob {
  id: string;
  version_id: string;
  attempts: number;
  max_attempts: number;
}

/** Thrown when the version is no longer wanted (deleted/replaced/job cancelled). */
class JobCancelled extends Error {}

/**
 * Atomically claims one runnable job: a QUEUED job whose retry time has come,
 * or a RUNNING job whose lease expired (worker crashed). SKIP LOCKED lets
 * several workers poll concurrently without double-claiming.
 */
export async function claimJob(): Promise<ClaimedJob | null> {
  const { rows } = await pool.query<ClaimedJob>(
    `UPDATE ingestion_jobs j
        SET state = 'RUNNING', attempts = j.attempts + 1,
            lease_expires_at = now() + make_interval(secs => $1), updated_at = now()
      WHERE j.id = (
        SELECT id FROM ingestion_jobs
         WHERE (state = 'QUEUED' AND next_attempt_at <= now())
            OR (state = 'RUNNING' AND lease_expires_at < now())
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING j.id, j.version_id, j.attempts, j.max_attempts`,
    [env.JOB_LEASE_SECONDS],
  );
  return rows[0] ?? null;
}

/** True while this exact claim (job id + attempt number) still owns a RUNNING job. */
async function stillOwned(job: ClaimedJob): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM ingestion_jobs j
       JOIN document_versions v ON v.id = j.version_id
       JOIN documents d ON d.id = v.document_id
      WHERE j.id = $1 AND j.attempts = $2 AND j.state = 'RUNNING'
        AND d.intended_version_id = v.id AND d.deleted_at IS NULL`,
    [job.id, job.attempts],
  );
  return rowCount === 1;
}

export async function processJob(job: ClaimedJob): Promise<void> {
  const started = Date.now();
  const log = logger.child({ jobId: job.id, versionId: job.version_id, attempt: job.attempts });

  if (job.attempts > job.max_attempts) {
    await failJob(job, 'Processing did not complete after repeated attempts.');
    return;
  }
  const heartbeat = setInterval(() => {
    void pool
      .query(
        `UPDATE ingestion_jobs SET lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
          WHERE id = $1 AND attempts = $2 AND state = 'RUNNING'`,
        [job.id, job.attempts, env.JOB_LEASE_SECONDS],
      )
      .catch(() => undefined);
  }, (env.JOB_LEASE_SECONDS * 1000) / 3);

  try {
    const assertOwned = async () => {
      if (!(await stillOwned(job))) throw new JobCancelled();
    };
    await assertOwned();
    const [version] = await db.select().from(versions).where(eq(versions.id, job.version_id));
    if (!version) throw new JobCancelled();

    // Visible progress; conditional so a deleted/replaced document is never touched.
    await db.transaction(async (tx) => {
      await tx
        .update(versions)
        .set({ status: 'PROCESSING', error: null, updatedAt: new Date() })
        .where(and(eq(versions.id, version.id), sql`${versions.status} <> 'SUPERSEDED'`));
      await tx
        .update(documents)
        .set({ status: 'PROCESSING', updatedAt: new Date() })
        .where(and(eq(documents.id, version.documentId), eq(documents.intendedVersionId, version.id), sql`${documents.deletedAt} IS NULL`));
    });

    const file = await storage.read(version.storageKey);
    const parsed = await parsePdf(new Uint8Array(file), env.MAX_PDF_PAGES, assertOwned);
    // Keep section context and overlap across batches. Publish only after all succeed.
    const pieces: Chunk[] = [];
    const vectors: number[][] = [];
    const chunksToIndex = iterateChunks(parsed.blocks, {
      maxTokens: env.CHUNK_SIZE_TOKENS,
      overlapTokens: env.CHUNK_OVERLAP_TOKENS,
    });
    let batch: string[] = [];
    for (const piece of chunksToIndex) {
      pieces.push(piece);
      batch.push(piece.content);
      if (batch.length === env.EMBEDDING_BATCH_SIZE) {
        vectors.push(...await embedTexts(batch, assertOwned));
        batch = [];
      }
    }
    if (batch.length) vectors.push(...await embedTexts(batch, assertOwned));
    if (!pieces.length) throw new PdfProcessingError('No indexable text was found in this PDF.');

    // Activation: one transaction, under the document row lock, re-checking that
    // this version is still intended and this claim still owns the job. Chunks
    // become visible together with activation or not at all.
    const activated = await db.transaction(async (tx) => {
      const [doc] = await tx.select().from(documents).where(eq(documents.id, version.documentId)).for('update');
      const [current] = await tx
        .select({ state: ingestionJobs.state, attempts: ingestionJobs.attempts })
        .from(ingestionJobs)
        .where(eq(ingestionJobs.id, job.id));
      if (!doc || doc.deletedAt || doc.intendedVersionId !== version.id || current?.state !== 'RUNNING' || current.attempts !== job.attempts) {
        return false;
      }
      await tx.delete(chunks).where(eq(chunks.versionId, version.id)); // idempotent re-run
      for (let i = 0; i < pieces.length; i += 100) {
        await tx.insert(chunks).values(
          pieces.slice(i, i + 100).map((p, k) => ({
            versionId: version.id,
            chunkIndex: p.index,
            pageStart: p.pageStart,
            pageEnd: p.pageEnd,
            content: p.content,
            tokenCount: p.tokenCount,
            [useLocalEmbeddings ? 'bgeEmbedding' : 'embedding']: vectors[i + k]!,
            metadata: p.metadata as unknown as Record<string, unknown>,
          })),
        );
      }
      await tx
        .update(versions)
        .set({ status: 'READY', pageCount: parsed.pageCount, error: null, updatedAt: new Date() })
        .where(eq(versions.id, version.id));
      await tx
        .update(documents)
        .set({ activeVersionId: version.id, status: 'READY', updatedAt: new Date() })
        .where(eq(documents.id, doc.id));
      await tx
        .update(ingestionJobs)
        .set({ state: 'SUCCEEDED', leaseExpiresAt: null, error: null, updatedAt: new Date() })
        .where(eq(ingestionJobs.id, job.id));
      return true;
    });
    if (!activated) throw new JobCancelled();
    log.info({ chunks: pieces.length, pages: parsed.pageCount, durationMs: Date.now() - started }, 'ingestion succeeded');
  } catch (err) {
    if (err instanceof JobCancelled) {
      await pool.query(`UPDATE ingestion_jobs SET state = 'CANCELLED', updated_at = now() WHERE id = $1 AND attempts = $2 AND state = 'RUNNING'`, [
        job.id,
        job.attempts,
      ]);
      log.info({ durationMs: Date.now() - started }, 'ingestion cancelled: version no longer intended');
      return;
    }
    const permanent = err instanceof PdfProcessingError && err.permanent;
    log.warn({ err: errorSummary(err), permanent, durationMs: Date.now() - started }, 'ingestion attempt failed');
    if (permanent || job.attempts >= job.max_attempts) {
      await failJob(job, permanent ? (err as Error).message : 'Processing failed after several attempts. You can retry.');
    } else {
      const retryHint = /retry in (\d+(?:\.\d+)?)s/i.exec((err as Error)?.message ?? '');
      const hintedSeconds = retryHint ? Math.ceil(Number(retryHint[1])) + 2 : 0;
      const backoffSeconds = Math.min(300, Math.max(5 * 2 ** (job.attempts - 1), hintedSeconds));
      await pool.query(
        `UPDATE ingestion_jobs SET state = 'QUEUED', lease_expires_at = NULL,
                next_attempt_at = now() + make_interval(secs => $3), error = $4, updated_at = now()
          WHERE id = $1 AND attempts = $2 AND state = 'RUNNING'`,
        [job.id, job.attempts, backoffSeconds, 'Transient processing error; will retry'],
      );
    }
  } finally {
    clearInterval(heartbeat);
  }
}

/** Final failure with a user-safe message. The document is marked FAILED only if this is still its intended version. */
async function failJob(job: ClaimedJob, message: string) {
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(ingestionJobs)
      .set({ state: 'FAILED', leaseExpiresAt: null, error: message, updatedAt: new Date() })
      .where(and(eq(ingestionJobs.id, job.id), eq(ingestionJobs.attempts, job.attempts), eq(ingestionJobs.state, 'RUNNING')))
      .returning({ id: ingestionJobs.id });
    if (!updated.length) return;
    const [version] = await tx
      .update(versions)
      .set({ status: 'FAILED', error: message, updatedAt: new Date() })
      .where(and(eq(versions.id, job.version_id), sql`${versions.status} <> 'SUPERSEDED'`))
      .returning();
    if (version) {
      await tx
        .update(documents)
        .set({ status: 'FAILED', updatedAt: new Date() })
        .where(and(eq(documents.id, version.documentId), eq(documents.intendedVersionId, version.id), sql`${documents.deletedAt} IS NULL`));
    }
  });
}

/** Processes jobs until none are runnable. Returns the number processed (used by tests). */
export async function drainIngestionQueue(): Promise<number> {
  let n = 0;
  for (let job = await claimJob(); job; job = await claimJob()) {
    await processJob(job);
    n++;
  }
  return n;
}
