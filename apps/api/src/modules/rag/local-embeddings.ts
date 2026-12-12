import { env } from '../../config/env.js';

export async function embedLocal(texts: string[], query = false): Promise<number[][]> {
  const response = await fetch(new URL('/embed', env.LOCAL_EMBEDDING_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ texts, query }),
    signal: AbortSignal.timeout(env.MODEL_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Local embedding service returned HTTP ${response.status}`);
  const vectors = await response.json() as number[][];
  if (!Array.isArray(vectors) || vectors.length !== texts.length || vectors.some((v) =>
    !Array.isArray(v) || v.length !== 384 || !v.every(Number.isFinite) || !v.some((n) => n !== 0))) {
    throw new Error('Invalid BGE embedding response');
  }
  return vectors;
}
