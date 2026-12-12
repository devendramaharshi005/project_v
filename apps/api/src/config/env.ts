import { MAX_PDF_ATTACHMENTS } from '@di/shared';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

/** Must match the vector(1536) column in migrations/0001_init.sql. */
export const EMBEDDING_DIMENSIONS = 1536;

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().min(1),
    SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
    SESSION_TTL_HOURS: z.coerce.number().positive().max(24 * 30).default(24),
    COOKIE_SECURE: bool.default(false),
    /** Comma-separated origins allowed to make state-changing requests (the web app origin). */
    APP_ORIGINS: z.string().default('http://localhost:3000'),
    TRUST_PROXY: z.coerce.number().int().min(0).default(1),

    STORAGE_DIR: z.string().default('./storage'),
    MAX_UPLOAD_MB: z.coerce.number().positive().max(200).default(30),
    MAX_FILES_PER_UPLOAD: z.coerce.number().int().positive().max(MAX_PDF_ATTACHMENTS).default(MAX_PDF_ATTACHMENTS),
    MAX_PDF_PAGES: z.coerce.number().int().positive().default(2000),

    LLM_PROVIDER: z.enum(['openai', 'gemini', 'groq', 'mock']).default('openai'),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_BASE_URL: z.url().optional().or(z.literal('').transform(() => undefined)),
    OPENAI_CHAT_MODEL: z.string().default('gpt-4.1-mini'),
    OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_BASE_URL: z.url().default('https://generativelanguage.googleapis.com/v1beta/openai/'),
    GEMINI_CHAT_MODEL: z.string().default('gemini-3.5-flash-lite'),
    GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
    EMBEDDING_PROVIDER: z.enum(['auto', 'local']).default('auto'),
    LOCAL_EMBEDDING_URL: z.url().default('http://embeddings:8080'),
    GROQ_API_KEY: z.string().optional(),
    GROQ_BASE_URL: z.url().default('https://api.groq.com/openai/v1'),
    GROQ_CHAT_MODEL: z.string().default('openai/gpt-oss-120b'),
    EMBEDDING_DIMENSIONS: z.coerce.number().int().default(EMBEDDING_DIMENSIONS),
    MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    MODEL_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
    EMBEDDING_BATCH_SIZE: z.coerce.number().int().positive().max(512).default(64),
    EMBEDDING_TPM_LIMIT: z.coerce.number().int().min(0).default(0),

    CHUNK_SIZE_TOKENS: z.coerce.number().int().min(100).max(4000).default(800),
    CHUNK_OVERLAP_TOKENS: z.coerce.number().int().min(0).default(120),
    RETRIEVAL_VECTOR_TOP_K: z.coerce.number().int().positive().max(200).default(20),
    RETRIEVAL_KEYWORD_TOP_K: z.coerce.number().int().positive().max(200).default(20),
    RETRIEVAL_FINAL_K: z.coerce.number().int().positive().max(20).default(6),
    RRF_K: z.coerce.number().int().positive().default(60),
    MAX_CONTEXT_TOKENS: z.coerce.number().int().positive().default(6000),
    HISTORY_TURNS: z.coerce.number().int().min(0).max(10).default(3),

    JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).default(3),
    JOB_LEASE_SECONDS: z.coerce.number().int().positive().default(300),
    WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),

    AUTH_RATE_LIMIT_PER_15MIN: z.coerce.number().int().positive().default(30),
    API_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(300),
    ASK_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(20),
  })
  .superRefine((env, ctx) => {
    if (env.LLM_PROVIDER === 'openai' && !env.OPENAI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPENAI_API_KEY'],
        message: 'OPENAI_API_KEY is required when LLM_PROVIDER=openai',
      });
    }
    if (env.LLM_PROVIDER === 'gemini' && !env.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when LLM_PROVIDER=gemini',
      });
    }
    if (env.LLM_PROVIDER === 'groq') {
      if (!env.GROQ_API_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['GROQ_API_KEY'],
          message: 'GROQ_API_KEY is required when LLM_PROVIDER=groq',
        });
      }
    }
    if (env.EMBEDDING_DIMENSIONS !== EMBEDDING_DIMENSIONS) {
      ctx.addIssue({
        code: 'custom',
        path: ['EMBEDDING_DIMENSIONS'],
        message: `EMBEDDING_DIMENSIONS must be ${EMBEDDING_DIMENSIONS} to match the database schema`,
      });
    }
    if (env.CHUNK_OVERLAP_TOKENS >= env.CHUNK_SIZE_TOKENS) {
      ctx.addIssue({ code: 'custom', path: ['CHUNK_OVERLAP_TOKENS'], message: 'Overlap must be smaller than chunk size' });
    }
  });

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // Print field names and messages only; never echo values (they may be secrets).
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    console.error(`Invalid configuration:\n${issues}`);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export const useLocalEmbeddings = env.LLM_PROVIDER === 'groq' || (env.EMBEDDING_PROVIDER === 'local' && env.LLM_PROVIDER !== 'mock');
export const appOrigins = env.APP_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
