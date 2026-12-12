/** Error carrying an HTTP status and a stable machine-readable code. Messages must be safe to show users. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const notFound = (what = 'Resource') => new HttpError(404, 'NOT_FOUND', `${what} not found`);
export const badRequest = (message: string, details?: unknown) =>
  new HttpError(400, 'VALIDATION_ERROR', message, details);
export const conflict = (code: string, message: string) => new HttpError(409, code, message);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Malformed ids are reported exactly like foreign ids (404) so probing reveals nothing. */
export function parseId(value: unknown, what = 'Resource'): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw notFound(what);
  return value.toLowerCase();
}
