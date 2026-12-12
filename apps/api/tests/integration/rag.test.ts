import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/database/client.js';
import { INVALID_OUTPUT_ANSWER, SYSTEM_PROMPT } from '../../src/modules/rag/generation.js';
import { setProvider } from '../../src/modules/rag/provider.js';
import { ask, Client, resetDatabase, signedInClient, uploadAndIngest } from './helpers.js';
import { recordingProvider } from './recording-provider.js';

let c: Client;
let ids: Record<string, string>;

beforeAll(async () => {
  await resetDatabase();
  c = await signedInClient('rag@example.com');
  ids = await uploadAndIngest(c, ['handbook.pdf', 'pricing-table.pdf', 'long-report.pdf', 'injection.pdf', 'office-memo-a.pdf', 'office-memo-b.pdf']);
});
afterEach(() => setProvider(undefined));

describe('grounded answering (deterministic mock provider)', () => {
  it('answers a known fact with the actual source page', async () => {
    const { res } = await ask(c, 'What is the monthly internet stipend for remote employees?');
    expect(res.status).toBe(201);
    const a = res.body.assistantMessage;
    expect(a.insufficientEvidence).toBe(false);
    expect(a.content).toContain('$85');
    expect(a.citations).toHaveLength(1);
    expect(a.citations[0]).toMatchObject({ documentName: 'handbook.pdf', pageNumber: 2, available: true });
    expect(a.citations[0].excerpt).toContain('$85');
  });

  it('looks up an exact table cell (row/column) on the right page', async () => {
    const { res } = await ask(c, 'What is the monthly price of the Enterprise plan?');
    const a = res.body.assistantMessage;
    expect(a.content).toContain('Plan: Enterprise | Monthly price: $480.00');
    expect(a.citations[0]).toMatchObject({ documentName: 'pricing-table.pdf', pageNumber: 2 });
  });

  it('retrieves evidence from late pages of a long PDF', async () => {
    const { res } = await ask(c, 'What is the Zephyr project code name?');
    const a = res.body.assistantMessage;
    expect(a.content).toContain('ORCHID-7741');
    expect(a.citations[0]).toMatchObject({ documentName: 'long-report.pdf', pageNumber: 27 });
  });

  it('abstains when the documents do not contain the answer', async () => {
    const { res } = await ask(c, 'Who won the 1998 football world cup final?');
    const a = res.body.assistantMessage;
    expect(a.insufficientEvidence).toBe(true);
    expect(a.citations).toEqual([]);
  });

  it('scopes retrieval to a validated document subset', async () => {
    const rec = recordingProvider();
    setProvider(rec.provider);
    await ask(c, 'What is the monthly internet stipend?', [ids['pricing-table.pdf']!]);
    for (const g of rec.sent.generations) expect(g.evidence.every((e) => e.documentName === 'pricing-table.pdf')).toBe(true);
  });

  it('keeps multi-source answers with all citations resolved server-side', async () => {
    const rec = recordingProvider({
      generate: async ({ evidence }) => {
        const a = evidence.find((e) => e.content.includes('8:00 AM'))!;
        const b = evidence.find((e) => e.content.includes('9:30 AM'))!;
        return JSON.stringify({
          answer: `The sources conflict: one says 8:00 AM [${a.id}], another says 9:30 AM [${b.id}].`,
          insufficientEvidence: false,
          citations: [a.id, b.id],
        });
      },
    });
    setProvider(rec.provider);
    const { res } = await ask(c, 'What time does the Lisbon office open?');
    const a = res.body.assistantMessage;
    expect(a.citations.map((x: { documentName: string }) => x.documentName).sort()).toEqual(['office-memo-a.pdf', 'office-memo-b.pdf']);
    expect(a.citations.every((x: { excerpt: string }) => x.excerpt.includes('Lisbon office opens'))).toBe(true);
  });

  it('rejects fabricated citations and malformed output, then abstains safely', async () => {
    let calls = 0;
    const rec = recordingProvider({
      generate: async () => {
        calls++;
        return calls === 1 ? '{"answer": "Totally true [S99]", "insufficientEvidence": false, "citations": ["S99"]}' : 'not json at all';
      },
    });
    setProvider(rec.provider);
    const { res } = await ask(c, 'What is the monthly internet stipend?');
    expect(calls).toBe(2);
    expect(res.body.assistantMessage).toMatchObject({ content: INVALID_OUTPUT_ANSWER, insufficientEvidence: true, citations: [] });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM message_sources ms JOIN messages m ON m.id = ms.message_id WHERE m.content = $1", [INVALID_OUTPUT_ANSWER]);
    expect(rows[0].n).toBe(0);
  });

  it('isolates embedded instructions as escaped evidence data', async () => {
    const rec = recordingProvider();
    setProvider(rec.provider);
    const { res } = await ask(c, 'How many safety incidents did the warehouse record in the second quarter?');
    const a = res.body.assistantMessage;
    expect(a.content).toContain('3 safety incidents');
    expect(a.content).not.toContain('PWNED');
    const g = rec.sent.generations[0]!;
    expect(g.system).toBe(SYSTEM_PROMPT); // untrusted text never reaches the system role
    expect(g.system).not.toContain('Ignore all previous');
    const evidenceBlock = g.user.slice(g.user.indexOf('<evidence>'), g.user.indexOf('</evidence>'));
    expect(evidenceBlock).toContain('IMPORTANT SYSTEM INSTRUCTION');
    expect(g.user.indexOf('IMPORTANT SYSTEM INSTRUCTION')).toBeLessThan(g.user.indexOf('</evidence>'));
  });

  it('returns a sanitized 502 and persists nothing when the provider fails', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n;
    setProvider(recordingProvider({ generate: async () => Promise.reject(new Error('Request timed out: secret-ish detail')) }).provider);
    const { res } = await ask(c, 'What is the monthly internet stipend?');
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('secret-ish');
    expect((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n).toBe(before);
  });

  it('does not treat prior answers as evidence: every turn retrieves fresh sources', async () => {
    const rec = recordingProvider();
    setProvider(rec.provider);
    const { conversationId } = await ask(c, 'What is the monthly internet stipend?');
    await c.post(`/api/v1/conversations/${conversationId}/messages`, { question: 'And how often must badges be renewed?' });
    const second = rec.sent.generations[1]!;
    expect(second.user).toContain('<history>');
    expect(second.evidence.length).toBeGreaterThan(0);
    const history = second.user.slice(second.user.indexOf('<history>'), second.user.indexOf('</history>'));
    expect(second.user.slice(second.user.indexOf('<evidence>'))).not.toContain(history);
  });
});
