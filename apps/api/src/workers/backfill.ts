import { env, useLocalEmbeddings } from '../config/env.js';
import { pool } from '../database/client.js';
import { embedLocal } from '../modules/rag/local-embeddings.js';

// Each batch commits independently. Concurrent ingestion and cleanup can safely
// remove or replace chunks while inference runs outside a database transaction.
export async function backfillBatch(): Promise<number> {
  if (!useLocalEmbeddings) return 0;
  const { rows } = await pool.query<{ id: string; content: string }>(
    'SELECT id, content FROM chunks WHERE bge_embedding IS NULL ORDER BY id LIMIT $1',
    [env.EMBEDDING_BATCH_SIZE],
  );
  if (!rows.length) return 0;
  const vectors = await embedLocal(rows.map((row) => row.content));
  await pool.query(
    `UPDATE chunks c SET bge_embedding = batch.value::vector
     FROM unnest($1::uuid[], $2::text[]) AS batch(id, value)
     WHERE c.id = batch.id AND c.bge_embedding IS NULL`,
    [rows.map((row) => row.id), vectors.map((vector) => JSON.stringify(vector))],
  );
  return rows.length;
}
