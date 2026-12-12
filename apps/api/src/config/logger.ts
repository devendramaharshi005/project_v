import { pino } from 'pino';
import { env } from './env.js';

/**
 * Structured logger. Never log document bodies, excerpts, questions, answers,
 * credentials or tokens: log identifiers, counts and durations instead.
 * Redaction is a safety net, not a licence to pass sensitive objects in.
 */
export const logger = pino({
  level: env.NODE_ENV === 'test' ? (process.env.TEST_LOG_LEVEL ?? 'silent') : env.LOG_LEVEL,
  base: { service: process.env.SERVICE_NAME ?? 'api' },
  redact: {
    paths: [
      'req.headers.cookie',
      'req.headers.authorization',
      'req.headers["x-csrf-token"]',
      'password',
      '*.password',
      'passwordHash',
      'token',
      '*.token',
      'content',
      '*.content',
      'question',
      'answer',
      'excerpt',
    ],
    censor: '[redacted]',
  },
});
