import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { createApp } from './app.js';
import { pool } from './database/client.js';
import { ensureStorageDirs } from './modules/documents/storage.js';

await ensureStorageDirs();
const server = createApp().listen(env.PORT, () => {
  logger.info({ port: env.PORT, provider: env.LLM_PROVIDER }, 'api listening');
});
// Long enough for a model call; bounded so stuck connections are reclaimed.
server.requestTimeout = env.MODEL_TIMEOUT_MS * 3;

function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  server.close(() => void pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
