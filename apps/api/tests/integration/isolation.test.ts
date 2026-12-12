import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setProvider } from '../../src/modules/rag/provider.js';
import { ask, Client, fixture, resetDatabase, signedInClient, uploadAndIngest } from './helpers.js';
import { recordingProvider } from './recording-provider.js';

let alice: Client;
let bob: Client;
let aliceDoc: string;
let aliceConversation: string;

beforeEach(async () => {
  await resetDatabase();
  alice = await signedInClient('alice@example.com');
  bob = await signedInClient('bob@example.com');
  aliceDoc = (await uploadAndIngest(alice, ['canary-private.pdf']))['canary-private.pdf']!;
  aliceConversation = (await ask(alice, 'What is the vault access phrase?')).conversationId;
});
afterEach(() => setProvider(undefined));

describe('tenant isolation', () => {
  it('denies cross-user document access with the same 404 as a missing id', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    for (const path of [`/api/v1/documents/${aliceDoc}`, `/api/v1/documents/${aliceDoc}/file`]) {
      const theirs = await bob.get(path);
      const none = await bob.get(path.replace(aliceDoc, missing));
      expect(theirs.status).toBe(404);
      expect(theirs.body.error).toMatchObject({ code: none.body.error.code, message: none.body.error.message });
      expect(JSON.stringify(theirs.body)).not.toContain('canary');
    }
    expect((await bob.post(`/api/v1/documents/${aliceDoc}/retry`)).status).toBe(404);
    expect((await bob.del(`/api/v1/documents/${aliceDoc}`)).status).toBe(404);
    const replace = await bob.upload(`/api/v1/documents/${aliceDoc}/versions`, [{ name: 'x.pdf', data: await fixture('handbook.pdf') }], 'file');
    expect(replace.status).toBe(404);
    expect((await bob.get('/api/v1/documents')).body.documents).toEqual([]);
    // Alice's document is untouched.
    expect((await alice.get(`/api/v1/documents/${aliceDoc}`)).body.document.status).toBe('READY');
  });

  it('denies cross-user conversation access', async () => {
    expect((await bob.get(`/api/v1/conversations/${aliceConversation}/messages`)).status).toBe(404);
    expect((await bob.post(`/api/v1/conversations/${aliceConversation}/messages`, { question: 'hi' })).status).toBe(404);
    expect((await bob.del(`/api/v1/conversations/${aliceConversation}`)).status).toBe(404);
    expect((await bob.get('/api/v1/conversations')).body.conversations).toEqual([]);
    expect((await alice.get(`/api/v1/conversations/${aliceConversation}/messages`)).body.messages).toHaveLength(2);
  });

  it('never retrieves or sends another user’s content to the model (canary)', async () => {
    await uploadAndIngest(bob, ['handbook.pdf']);
    const rec = recordingProvider();
    setProvider(rec.provider);
    const { res } = await ask(bob, 'What is the vault access phrase CANARY private treasury?');
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('CANARY-7Q2X');
    expect(rec.sent.generations.length + rec.sent.embeds.length).toBeGreaterThan(0);
    for (const g of rec.sent.generations) {
      expect(g.evidence.every((e) => e.documentName === 'handbook.pdf')).toBe(true);
    }
    expect(rec.everythingSent()).not.toContain('CANARY-7Q2X');

    // Scoping a question to someone else's document id is rejected, not silently widened.
    const convo = await bob.post('/api/v1/conversations', {});
    const scoped = await bob.post(`/api/v1/conversations/${convo.body.conversation.id}/messages`, {
      question: 'vault access phrase',
      documentIds: [aliceDoc],
    });
    expect(scoped.status).toBe(404);
  });
});
