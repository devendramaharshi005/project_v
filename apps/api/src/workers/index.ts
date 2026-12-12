process.env.SERVICE_NAME ??= 'worker';
const { env } = await import('../config/env.js');
const { logger } = await import('../config/logger.js');
const { pool } = await import('../database/client.js');
const { ensureStorageDirs } = await import('../modules/documents/storage.js');
const { backfillBatch } = await import('./backfill.js');
const { claimJob, processJob } = await import('./ingestion.js');
const { runCleanupBatch, sweepOrphans } = await import('./cleanup.js');
const { errorSummary } = await import('../middleware/errors.js');
const { writeFile } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const path = await import('node:path');

/** Touched by the maintenance loop; the container healthcheck fails if it goes stale. */
const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? path.join(tmpdir(), 'worker-heartbeat');

/**
 * Background worker process: ingestion jobs (one at a time per process; scale by
 * running more workers), durable storage cleanup, and periodic orphan sweeping.
 */
let running = true;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ingestionLoop() {
  let backfill = true;
  while (running) {
    try {
      const job = await claimJob();
      if (job) await processJob(job);
      else if (backfill) backfill = (await backfillBatch()) > 0;
      else await sleep(env.WORKER_POLL_MS);
    } catch (err) {
      logger.error({ err: errorSummary(err) }, 'ingestion loop error');
      await sleep(5000);
    }
  }
}

async function maintenanceLoop() {
  let lastSweep = 0;
  while (running) {
    try {
      await writeFile(HEARTBEAT_FILE, String(Date.now()));
      await runCleanupBatch();
      if (Date.now() - lastSweep > 10 * 60_000) {
        lastSweep = Date.now();
        await sweepOrphans();
      }
    } catch (err) {
      logger.error({ err: errorSummary(err) }, 'maintenance loop error');
    }
    await sleep(5000);
  }
}

await ensureStorageDirs();
logger.info({ provider: env.LLM_PROVIDER }, 'worker started');
const loops = Promise.all([ingestionLoop(), maintenanceLoop()]);

async function shutdown(signal: string) {
  logger.info({ signal }, 'worker stopping');
  running = false;
  // An in-flight job finishes or its lease expires and another worker resumes it.
  await Promise.race([loops, sleep(20_000)]);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
