import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the real Docker Compose stack (web, api, worker, db)
 * started with .env.e2e (deterministic mock model provider, port 3100):
 *   npm run e2e:up && npm run test:e2e && npm run e2e:down
 */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
