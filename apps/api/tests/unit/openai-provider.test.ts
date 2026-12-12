import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenAIProvider } from '../../src/modules/rag/provider.js';

/**
 * Exercises the real OpenAI SDK adapter against a local stub of the HTTP API
 * (no key, no network): request shape, structured-output settings, response
 * parsing, refusal handling and embedding validation.
 */
const requests: { path: string; body: Record<string, unknown> }[] = [];
let reply: (path: string, body: Record<string, unknown>) => unknown;
let server: Server;
let baseURL: string;

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    requests.push({ path: req.url ?? '', body });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply(req.url ?? '', body)));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const provider = (chatModel = 'gpt-4.1-mini') =>
  createOpenAIProvider({ apiKey: 'test-key', baseURL, chatModel, embeddingModel: 'text-embedding-3-small', timeoutMs: 5000, maxRetries: 0 });

const vec = (x: number) => new Array(1536).fill(x);

describe('OpenAI provider adapter', () => {
  it('requests embeddings and returns them in input order', async () => {
    reply = () => ({
      object: 'list',
      model: 'text-embedding-3-small',
      data: [
        { object: 'embedding', index: 1, embedding: vec(0.2) },
        { object: 'embedding', index: 0, embedding: vec(0.1) },
      ],
      usage: { prompt_tokens: 2, total_tokens: 2 },
    });
    const out = await provider().embed(['first', 'second']);
    expect(out.map((v) => v[0])).toEqual([0.1, 0.2]);
    const last = requests.at(-1)!;
    expect(last.path).toBe('/v1/embeddings');
    expect(last.body).toMatchObject({ model: 'text-embedding-3-small', input: ['first', 'second'], dimensions: 1536 });
  });

  it('rejects embeddings with the wrong dimension', async () => {
    reply = () => ({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [1, 2, 3] }], usage: {} });
    await expect(provider().embed(['x'])).rejects.toThrow(/unexpected shape/);
  });

  it('asks for strict structured output and returns the raw JSON content', async () => {
    const content = JSON.stringify({ answer: 'Thirty days [S1].', insufficientEvidence: false, citations: ['S1'] });
    reply = () => ({
      id: 'c1',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-4.1-mini',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content, refusal: null } }],
    });
    const raw = await provider().generate({ system: 'SYS', user: 'USER', question: 'q', evidence: [] });
    expect(raw).toBe(content);
    const body = requests.at(-1)!.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(requests.at(-1)!.path).toBe('/v1/chat/completions');
    expect(body.model).toBe('gpt-4.1-mini');
    expect(body.temperature).toBe(0);
    expect(body.messages).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
    ]);
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema.required).toEqual(['answer', 'insufficientEvidence', 'citations']);
  });

  it('omits temperature for reasoning models and maps refusals to abstention', async () => {
    reply = () => ({
      id: 'c2',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-5-mini',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: null, refusal: 'I cannot help.' } }],
    });
    const raw = await provider('gpt-5-mini').generate({ system: 's', user: 'u', question: 'q', evidence: [] });
    expect(JSON.parse(raw)).toMatchObject({ insufficientEvidence: true, citations: [] });
    expect(JSON.parse(raw).answer).toMatch(/do not contain enough information/);
    expect('temperature' in requests.at(-1)!.body).toBe(false);
  });
});
