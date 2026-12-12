import { createHash } from 'node:crypto';
import { EMBEDDING_DIMENSIONS } from '../../config/env.js';
import type { ModelProvider } from './provider.js';
import { contentWords } from './tokens.js';

/**
 * Deterministic stand-in for the model provider, for automated tests and
 * offline end-to-end runs only (LLM_PROVIDER=mock). It is NOT a language model:
 *  - embed(): hashed bag-of-words vectors, so lexical overlap ~ cosine similarity.
 *  - generate(): returns the evidence sentence with the highest word overlap with
 *    the question, cited; abstains when overlap is weak. It never follows
 *    instructions found in evidence.
 */

function hashIndex(token: string): { index: number; sign: number } {
  const h = createHash('sha256').update(token).digest();
  return { index: h.readUInt32BE(0) % EMBEDDING_DIMENSIONS, sign: h[4]! & 1 ? 1 : -1 };
}

export function mockEmbedding(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of contentWords(text)) {
    const { index, sign } = hashIndex(word);
    v[index]! += sign;
  }
  const norm = Math.hypot(...v);
  // A zero vector breaks cosine distance; give empty text a fixed direction.
  if (norm === 0) {
    v[0] = 1;
    return v;
  }
  return v.map((x) => x / norm);
}

export function createMockProvider(): ModelProvider {
  return {
    name: 'mock',
    async embed(texts) {
      return texts.map(mockEmbedding);
    },
    async generate({ question, evidence }) {
      const q = new Set(contentWords(question));
      let best: { id: string; sentence: string; score: number } | undefined;
      for (const ev of evidence) {
        const sentences = ev.content.split(/\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
        for (const sentence of sentences) {
          if (/^(section|table columns):/i.test(sentence)) continue;
          const words = new Set(contentWords(sentence));
          let hits = 0;
          for (const w of q) if (words.has(w)) hits++;
          const score = q.size ? hits / q.size : 0;
          if (!best || score > best.score) best = { id: ev.id, sentence, score };
        }
      }
      if (!best || best.score < 0.5) {
        return JSON.stringify({
          answer: 'The provided documents do not contain enough information to answer this question.',
          insufficientEvidence: true,
          citations: [],
        });
      }
      return JSON.stringify({
        answer: `${best.sentence} [${best.id}]`,
        insufficientEvidence: false,
        citations: [best.id],
      });
    },
  };
}
