import { setTimeout as delay } from 'node:timers/promises';
import { env, useLocalEmbeddings } from '../../config/env.js';
import { getProvider } from './provider.js';
import { countTokens } from './tokens.js';

const WINDOW_MS = 62_000;
const usageWindow: { at: number; tokens: number }[] = [];

function pruneWindow(now: number): number {
  while (usageWindow.length && now - usageWindow[0]!.at >= WINDOW_MS) {
    usageWindow.shift();
  }
  return usageWindow.reduce((sum, entry) => sum + entry.tokens, 0);
}

async function waitForTokenBudget(tokens: number, beforeBatch?: () => Promise<void>): Promise<void> {
  const limit = env.EMBEDDING_TPM_LIMIT;
  if (useLocalEmbeddings || limit <= 0 || tokens <= 0) return;
  while (true) {
    const now = Date.now();
    const used = pruneWindow(now);
    if (used + tokens <= limit || usageWindow.length === 0) {
      usageWindow.push({ at: now, tokens });
      return;
    }
    const waitMs = Math.max(1000, WINDOW_MS - (now - usageWindow[0]!.at) + 500);
    await delay(Math.min(waitMs, WINDOW_MS));
    await beforeBatch?.();
  }
}

/**
 * Embeds texts in bounded batches. Transient provider errors are retried with
 * exponential backoff by the SDK (MODEL_MAX_RETRIES); the ingestion job adds a
 * second, durable retry layer. When EMBEDDING_TPM_LIMIT is set, batches are
 * paced within a 62s sliding token window so free-tier quotas aren't exceeded.
 */
export async function embedTexts(texts: string[], beforeBatch?: () => Promise<void>): Promise<number[][]> {
  const provider = getProvider();
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += env.EMBEDDING_BATCH_SIZE) {
    await beforeBatch?.();
    const batch = texts.slice(i, i + env.EMBEDDING_BATCH_SIZE);
    const batchTokens = env.EMBEDDING_TPM_LIMIT > 0 ? batch.reduce((n, t) => n + countTokens(t), 0) : 0;
    await waitForTokenBudget(batchTokens, beforeBatch);
    const vectors = await provider.embed(batch).catch(async (error: unknown) => {
      // After SDK retries, give a throttled batch one fresh quota window
      // before the worker has to restart the entire document.
      if (env.MODEL_MAX_RETRIES === 0 || !(error instanceof Error) ||
          !('status' in error) || error.status !== 429) throw error;
      await delay(WINDOW_MS);
      await beforeBatch?.();
      await waitForTokenBudget(batchTokens, beforeBatch);
      return provider.embed(batch);
    });
    if (vectors.length !== batch.length || vectors.some((v) => v.some((x) => !Number.isFinite(x)))) {
      throw new Error('Embedding provider returned invalid vectors');
    }
    out.push(...vectors);
  }
  return out;
}

export async function embedQuery(text: string): Promise<number[]> {
  await waitForTokenBudget(env.EMBEDDING_TPM_LIMIT > 0 ? countTokens(text) : 0);
  const [vector] = await getProvider().embed([text], true);
  if (!vector) throw new Error('Embedding provider returned no vector');
  return vector;
}
