import { CSRF_HEADER, type ApiError } from '@di/shared';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function csrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)di_csrf=([a-f0-9]+)/);
  return match?.[1] ?? '';
}

/** Ensures the CSRF cookie exists (any GET under /api/v1 mints it). */
async function ensureCsrf(): Promise<string> {
  let token = csrfToken();
  if (!token) {
    await fetch('/api/v1/auth/me', { credentials: 'same-origin' }).catch(() => undefined);
    token = csrfToken();
  }
  return token;
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  if (method !== 'GET' && method !== 'HEAD') headers.set(CSRF_HEADER, await ensureCsrf());
  const res = await fetch(`/api/v1${path}`, { ...init, method, headers, body, credentials: 'same-origin' });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as (T & Partial<ApiError>) | null;
  if (!res.ok && !(res.status === 400 && data && 'results' in data)) {
    const err = data?.error;
    throw new ApiRequestError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}
