import { logger } from '../config/logger.js';
import { pool } from '../database/client.js';
import { storage } from '../modules/documents/storage.js';

/**
 * Durable storage cleanup. Each cleanup_jobs row is a file that must be removed;
 * failures are retried forever with capped backoff and stay visible (the
 * document remains DELETING). A deleted document's row is removed only once no
 * cleanup rows reference it.
 */
export async function runCleanupBatch(limit = 20): Promise<{ removed: number; failed: number }> {
  const client = await pool.connect();
  let removed = 0;
  let failed = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; storage_key: string; attempts: number }>(
      `SELECT id, storage_key, attempts FROM cleanup_jobs
        WHERE next_attempt_at <= now()
        ORDER BY next_attempt_at
        FOR UPDATE SKIP LOCKED
        LIMIT $1`,
      [limit],
    );
    for (const job of rows) {
      try {
        await storage.remove(job.storage_key);
        await client.query('DELETE FROM cleanup_jobs WHERE id = $1', [job.id]);
        removed++;
      } catch (err) {
        failed++;
        const backoffSeconds = Math.min(3600, 10 * 2 ** Math.min(job.attempts, 10));
        await client.query(
          `UPDATE cleanup_jobs SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $2),
                  error = $3, updated_at = now() WHERE id = $1`,
          [job.id, backoffSeconds, `File removal failed (${(err as NodeJS.ErrnoException).code ?? 'error'})`],
        );
        logger.warn({ cleanupJobId: job.id, code: (err as NodeJS.ErrnoException).code }, 'storage cleanup failed; will retry');
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  await finalizeDeletedDocuments();
  return { removed, failed };
}

/** Hard-deletes DELETING documents whose files are all gone (cascades versions, jobs, provenance). */
export async function finalizeDeletedDocuments(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM documents d
      WHERE d.status = 'DELETING'
        AND NOT EXISTS (SELECT 1 FROM cleanup_jobs c WHERE c.document_id = d.id)`,
  );
  if (rowCount) logger.info({ documents: rowCount }, 'deleted documents finalized');
  return rowCount ?? 0;
}

/**
 * Removes stored files that no database row references (e.g. the process died
 * between writing the file and committing the upload). Only files older than
 * `minAgeMs` are considered, so in-flight uploads are never touched.
 */
export async function sweepOrphans(minAgeMs = 60 * 60_000): Promise<number> {
  await storage.sweepTemp(minAgeMs);
  const keys = await storage.listOlderThan(minAgeMs);
  if (!keys.length) return 0;
  const { rows } = await pool.query<{ key: string }>(
    `SELECT storage_key AS key FROM document_versions WHERE storage_key = ANY($1::text[])
     UNION SELECT storage_key FROM cleanup_jobs WHERE storage_key = ANY($1::text[])`,
    [keys],
  );
  const referenced = new Set(rows.map((r) => r.key));
  let removed = 0;
  for (const key of keys) {
    if (referenced.has(key)) continue;
    await storage.remove(key).catch(() => undefined);
    removed++;
  }
  if (removed) logger.info({ files: removed }, 'orphaned files removed');
  return removed;
}
