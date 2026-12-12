import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import * as schema from './schema.js';

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 60_000,
});

pool.on('error', (err) => logger.error({ err: err.message }, 'postgres pool error'));

export const db = drizzle(pool, { schema });
export type Db = NodePgDatabase<typeof schema>;
/** A Drizzle transaction handle (same query API as db). */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export { schema };
