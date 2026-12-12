import { describe, expect, it } from 'vitest';
import { HttpError, parseId } from '../../src/lib/errors.js';
import { sanitizeFilename } from '../../src/modules/documents/service.js';

describe('sanitizeFilename', () => {
  it('strips paths, control characters and unsafe symbols', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd.pdf');
    expect(sanitizeFilename('C:\\Users\\x\\report.pdf')).toBe('report.pdf');
    expect(sanitizeFilename('a\u0000b<script>.pdf')).toBe('ab_script_.pdf');
    expect(sanitizeFilename('..')).toBe('document.pdf');
    expect(sanitizeFilename('Résumé 2026.PDF')).toBe('Résumé 2026.PDF');
  });
});

describe('parseId', () => {
  it('treats malformed ids as not found (no 400 oracle)', () => {
    expect(() => parseId("1' OR 1=1 --")).toThrowError(HttpError);
    try {
      parseId('nope', 'Document');
    } catch (e) {
      expect((e as HttpError).status).toBe(404);
    }
    expect(parseId('3F2504E0-4F89-41D3-9A0C-0305E82C3301')).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  });
});

describe('rate-limit keys', () => {
  it('cannot be rotated by forging X-Forwarded-For', async () => {
    const { authKey, apiKey } = await import('../../src/middleware/rate-limit.js');
    const req = (ip: string, extra: object) => ({ ip, body: {}, cookies: {}, ...extra }) as never;
    expect(authKey(req('203.0.113.7', { body: { email: ' Alice@Example.com ' } }))).toBe(
      authKey(req('203.0.113.8', { body: { email: 'alice@example.com' } })),
    );
    expect(apiKey(req('203.0.113.7', { cookies: { di_session: 'tok' } }))).toBe(apiKey(req('198.51.100.1', { cookies: { di_session: 'tok' } })));
    expect(apiKey(req('203.0.113.7', { cookies: { di_session: 'tok' } }))).not.toContain('tok');
    // Anonymous requests without an identity fall back to the IP.
    expect(authKey(req('203.0.113.7', {}))).toBe('ip:203.0.113.7');
  });
});
