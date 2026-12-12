import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Host-side tests read connection settings from the repo .env (if present).
const rootEnv = path.resolve(import.meta.dirname, '../../.env');
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const testDbUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://docintel:docintel@localhost:55432/docintel_test';

const common = {
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-0123456789-0123456789',
  LLM_PROVIDER: 'mock',
  OPENAI_API_KEY: '',
  APP_ORIGINS: 'http://localhost:3000',
  STORAGE_DIR: path.join(tmpdir(), 'docintel-test-storage'),
  MAX_UPLOAD_MB: '2',
  MAX_PDF_PAGES: '40',
  JOB_MAX_ATTEMPTS: '2',
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          env: { ...common, DATABASE_URL: 'postgres://unused@localhost:1/unused' },
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          env: { ...common, DATABASE_URL: testDbUrl, TEST_DATABASE_URL: testDbUrl },
          globalSetup: ['tests/integration/global-setup.ts'],
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
