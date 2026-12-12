import { embedLocal } from './local-embeddings.js';
import OpenAI from 'openai';
import { env, EMBEDDING_DIMENSIONS, useLocalEmbeddings } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { createMockProvider } from './mock-provider.js';

export interface EvidenceForModel {
  id: string;
  documentName: string;
  pageStart: number;
  pageEnd: number;
  content: string;
}

export interface GenerationRequest {
  system: string;
  user: string;
  /** Structured copy of the same inputs; only the deterministic mock provider reads it. */
  question: string;
  evidence: EvidenceForModel[];
}

/**
 * The only capabilities the model is given: embed text and return one JSON
 * answer. No tools, no database access, no secrets.
 */
export interface ModelProvider {
  readonly name: string;
  embed(texts: string[], query?: boolean): Promise<number[][]>;
  /** Returns the raw model output (expected JSON); validated by citations.ts. */
  generate(request: GenerationRequest): Promise<string>;
}

/** JSON schema for structured output; mirrors modelAnswerSchema in @di/shared. */
const ANSWER_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'insufficientEvidence', 'citations'],
  properties: {
    answer: { type: 'string', description: 'Answer text with inline evidence markers like [S1].' },
    insufficientEvidence: { type: 'boolean' },
    citations: { type: 'array', items: { type: 'string' }, description: 'Evidence IDs used, e.g. ["S1"].' },
  },
} as const;

export interface OpenAIProviderConfig {
  providerName?: string;
  apiKey?: string;
  baseURL?: string;
  chatModel: string;
  embeddingModel: string;
  embeddingDimensions?: number;
  timeoutMs: number;
  maxRetries: number;
}

const envConfig = (): OpenAIProviderConfig => ({
  providerName: 'openai',
  apiKey: env.OPENAI_API_KEY,
  baseURL: env.OPENAI_BASE_URL,
  chatModel: env.OPENAI_CHAT_MODEL,
  embeddingModel: env.OPENAI_EMBEDDING_MODEL,
  embeddingDimensions: env.OPENAI_EMBEDDING_MODEL === 'text-embedding-ada-002' ? undefined : EMBEDDING_DIMENSIONS,
  timeoutMs: env.MODEL_TIMEOUT_MS,
  maxRetries: env.MODEL_MAX_RETRIES,
});

const geminiConfig = (): OpenAIProviderConfig => ({
  providerName: 'gemini',
  apiKey: env.GEMINI_API_KEY,
  baseURL: env.GEMINI_BASE_URL,
  chatModel: env.GEMINI_CHAT_MODEL,
  embeddingModel: env.GEMINI_EMBEDDING_MODEL,
  embeddingDimensions: EMBEDDING_DIMENSIONS,
  timeoutMs: env.MODEL_TIMEOUT_MS,
  maxRetries: env.MODEL_MAX_RETRIES,
});

const groqChatConfig = (): OpenAIProviderConfig => ({
  providerName: 'groq',
  apiKey: env.GROQ_API_KEY,
  baseURL: env.GROQ_BASE_URL,
  chatModel: env.GROQ_CHAT_MODEL,
  embeddingModel: env.GEMINI_EMBEDDING_MODEL,
  timeoutMs: env.MODEL_TIMEOUT_MS,
  maxRetries: env.MODEL_MAX_RETRIES,
});

export function createOpenAIProvider(config: OpenAIProviderConfig = envConfig()): ModelProvider {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    timeout: config.timeoutMs,
    maxRetries: config.maxRetries, // SDK retries 408/409/429/5xx and network errors with exponential backoff
  });
  // Reasoning-model families reject a custom temperature.
  const supportsTemperature = !/^(o\d|gpt-5)/.test(config.chatModel);
  const embeddingDimensions =
    config.embeddingDimensions ?? (config.embeddingModel === 'text-embedding-ada-002' ? undefined : EMBEDDING_DIMENSIONS);

  return {
    name: config.providerName ?? 'openai',
    async embed(texts) {
      const res = await client.embeddings.create({
        model: config.embeddingModel,
        input: texts,
        ...(embeddingDimensions !== undefined ? { dimensions: embeddingDimensions } : {}),
      });
      const vectors = [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
      if (vectors.length !== texts.length || vectors.some((v) => v.length !== EMBEDDING_DIMENSIONS)) {
        throw new Error(`Embedding provider returned unexpected shape (expected ${texts.length}x${EMBEDDING_DIMENSIONS})`);
      }
      return vectors;
    },
    async generate({ system, user }) {
      const res = await client.chat.completions.create({
        model: config.chatModel,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        ...(supportsTemperature ? { temperature: 0 } : {}),
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'grounded_answer', strict: true, schema: ANSWER_JSON_SCHEMA },
        },
      });
      const choice = res.choices[0];
      // A refusal is treated as an abstention (never as an answer).
      if (choice?.message.refusal) return JSON.stringify({ answer: REFUSAL_ANSWER, insufficientEvidence: true, citations: [] });
      return choice?.message.content ?? '';
    },
  };
}

const REFUSAL_ANSWER = 'The provided documents do not contain enough information to answer this question.';

let provider: ModelProvider | undefined;

export function getProvider(): ModelProvider {
  if (!provider) {
    if (env.LLM_PROVIDER === 'mock') {
      provider = createMockProvider();
      logger.warn('LLM_PROVIDER=mock: deterministic test provider in use. Answers are NOT produced by a language model.');
    } else if (env.LLM_PROVIDER === 'gemini') {
      provider = createOpenAIProvider(geminiConfig());
    } else if (env.LLM_PROVIDER === 'groq') {
      provider = createOpenAIProvider(groqChatConfig());
    } else {
      provider = createOpenAIProvider();
    }
    if (useLocalEmbeddings) provider = { ...provider, embed: embedLocal };
  }
  return provider;
}

/** Test hook: replace the provider (e.g. to simulate failures or malformed output). */
export function setProvider(next: ModelProvider | undefined): void {
  provider = next;
}
