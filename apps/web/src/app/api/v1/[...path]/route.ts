import type { NextRequest } from 'next/server';

/**
 * Same-origin proxy to the Express API. The browser only ever talks to this
 * origin, so session cookies stay first-party and no CORS is needed. Resolved
 * at request time (API_INTERNAL_URL), streams bodies both ways (uploads, PDFs).
 */
export const dynamic = 'force-dynamic';

const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';
const FORWARD_REQUEST = ['accept', 'content-type', 'content-length', 'cookie', 'origin', 'x-csrf-token', 'x-request-id', 'x-forwarded-for'];
const DROP_RESPONSE = ['content-encoding', 'transfer-encoding', 'connection', 'keep-alive'];

async function proxy(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  if (path.some((p) => p === '.' || p === '..' || p.includes('/'))) {
    return Response.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, { status: 404 });
  }
  const target = new URL(`/api/v1/${path.map(encodeURIComponent).join('/')}`, API);
  target.search = req.nextUrl.search;

  const headers = new Headers();
  for (const name of FORWARD_REQUEST) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      // Required by Node fetch to stream a request body.
      ...(hasBody ? { duplex: 'half' } : {}),
      redirect: 'manual',
      cache: 'no-store',
    } as RequestInit);
  } catch {
    return Response.json({ error: { code: 'API_UNAVAILABLE', message: 'The service is unavailable. Try again shortly.' } }, { status: 503 });
  }
  const out = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!DROP_RESPONSE.includes(key) && key !== 'set-cookie') out.set(key, value);
  });
  for (const cookie of upstream.headers.getSetCookie()) out.append('set-cookie', cookie);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
