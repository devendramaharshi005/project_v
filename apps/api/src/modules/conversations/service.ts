import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AskQuestionInput, AskResponse, Citation, Conversation, Message } from '@di/shared';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { db, pool, schema } from '../../database/client.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { selectExcerpt } from '../rag/citations.js';
import type { PageSpan } from '../rag/chunker.js';
import { generateAnswer, INSUFFICIENT_ANSWER, type HistoryTurn } from '../rag/generation.js';
import type { EvidenceForModel } from '../rag/provider.js';
import { retrieve, type RetrievedChunk } from '../rag/retrieval.js';

const { conversations, messages, messageSources, documents } = schema;

export const NO_READY_DOCUMENTS_ANSWER =
  'None of the selected documents are ready to search yet. Upload a PDF or wait for processing to finish.';

const toConversation = (c: typeof conversations.$inferSelect): Conversation => ({
  id: c.id,
  title: c.title,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

export async function createConversation(userId: string, title?: string): Promise<Conversation> {
  const [row] = await db.insert(conversations).values({ userId, title: title ?? 'New chat' }).returning();
  return toConversation(row!);
}

export async function listConversations(userId: string, limit: number, offset: number): Promise<Conversation[]> {
  const rows = await db
    .select()
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(desc(conversations.updatedAt))
    .limit(limit)
    .offset(offset);
  return rows.map(toConversation);
}

async function getOwnedConversation(userId: string, id: string) {
  const [row] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .limit(1);
  if (!row) throw notFound('Conversation');
  return row;
}

export async function deleteConversation(userId: string, id: string): Promise<void> {
  const deleted = await db
    .delete(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .returning({ id: conversations.id });
  if (!deleted.length) throw notFound('Conversation');
}

// ---------- Messages with server-resolved citations ----------

interface SourceRow {
  message_id: string;
  evidence_id: string;
  document_id: string;
  version_id: string;
  page_start: number;
  page_end: number;
  document_name: string;
  content: string | null;
  metadata: { pageSpans?: PageSpan[] } | null;
  available: boolean;
}

/**
 * Resolves citations from provenance rows. A source is available only while its
 * version is still the active version of an owned, non-deleted document;
 * otherwise it is returned without an excerpt.
 */
async function loadCitations(userId: string, msgs: { id: string; content: string | null }[]): Promise<Map<string, Citation[]>> {
  const out = new Map<string, Citation[]>();
  if (!msgs.length) return out;
  const { rows } = await pool.query<SourceRow>(
    `SELECT ms.message_id, ms.evidence_id, ms.document_id, ms.version_id, ms.page_start, ms.page_end,
            d.name AS document_name, c.content, c.metadata,
            (c.id IS NOT NULL AND d.active_version_id = ms.version_id AND d.deleted_at IS NULL AND d.status = 'READY') AS available
     FROM message_sources ms
     JOIN documents d ON d.id = ms.document_id AND d.user_id = $1
     LEFT JOIN chunks c ON c.id = ms.chunk_id
     WHERE ms.message_id = ANY($2::uuid[])
     ORDER BY ms.message_id, length(ms.evidence_id), ms.evidence_id`,
    [userId, msgs.map((m) => m.id)],
  );
  const answers = new Map(msgs.map((m) => [m.id, m.content ?? '']));
  for (const r of rows) {
    let excerpt: string | null = null;
    let page = r.page_start;
    if (r.available && r.content) {
      const sel = selectExcerpt(r.content, answers.get(r.message_id) ?? '', r.metadata?.pageSpans, r.page_start);
      excerpt = sel.excerpt;
      page = sel.page;
    }
    const list = out.get(r.message_id) ?? [];
    list.push({
      id: r.evidence_id,
      documentId: r.document_id,
      versionId: r.version_id,
      documentName: r.document_name,
      pageNumber: page,
      pageEnd: r.page_end,
      excerpt,
      available: r.available,
    });
    out.set(r.message_id, list);
  }
  return out;
}

function toMessage(m: typeof messages.$inferSelect, citations: Citation[] = []): Message {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    insufficientEvidence: m.insufficientEvidence,
    sourceStatus: m.sourceStatus,
    citations,
    createdAt: m.createdAt.toISOString(),
  };
}

export async function listMessages(userId: string, conversationId: string): Promise<Message[]> {
  await getOwnedConversation(userId, conversationId);
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt), asc(messages.role));
  const citations = await loadCitations(userId, rows.filter((r) => r.role === 'assistant'));
  return rows.map((r) => toMessage(r, citations.get(r.id)));
}

// ---------- Asking ----------

/** Model/provider failures (timeouts, outages, quota) become a sanitized 502; nothing is persisted. */
async function withProviderErrors<T>(fn: () => Promise<T>, requestId: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    logger.error({ requestId, err: { name: (err as Error).name, message: (err as Error).message } }, 'model provider call failed');
    throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'The answering service is temporarily unavailable. Please try again.');
  }
}

/** Bounded, still-valid context: recent user questions and CURRENT (not stale/removed) answers only. */
async function loadHistory(conversationId: string): Promise<HistoryTurn[]> {
  if (env.HISTORY_TURNS === 0) return [];
  const rows = await db
    .select({ role: messages.role, content: messages.content, status: messages.sourceStatus, ie: messages.insufficientEvidence })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(env.HISTORY_TURNS * 2);
  return rows
    .reverse()
    .filter((r) => r.content && (r.role === 'user' || (r.status === 'CURRENT' && !r.ie)))
    .map((r) => ({ role: r.role, content: r.content!.slice(0, 600) }));
}

async function validateDocumentScope(userId: string, documentIds: string[] | undefined) {
  if (!documentIds?.length) return undefined;
  const unique = [...new Set(documentIds)];
  const owned = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.userId, userId), inArray(documents.id, unique), isNull(documents.deletedAt)));
  if (owned.length !== unique.length) throw notFound('Document');
  return unique;
}

export async function askQuestion(
  userId: string,
  conversationId: string,
  input: AskQuestionInput,
  requestId: string,
): Promise<AskResponse> {
  const conversation = await getOwnedConversation(userId, conversationId);
  const scope = await validateDocumentScope(userId, input.documentIds);
  const history = await loadHistory(conversationId);

  // Fresh retrieval every turn. Follow-ups include the previous question so references resolve.
  const lastQuestion = [...history].reverse().find((h) => h.role === 'user')?.content;
  const retrievalQuery = lastQuestion ? `${lastQuestion}\n${input.question}` : input.question;

  const hasReady = await pool.query(
    `SELECT 1 FROM documents WHERE user_id = $1 AND status = 'READY' AND deleted_at IS NULL
       AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) LIMIT 1`,
    [userId, scope ?? null],
  );

  let evidence: RetrievedChunk[] = [];
  let result: { answer: string; insufficientEvidence: boolean; citedIds: string[] };
  if (!hasReady.rowCount) {
    result = { answer: NO_READY_DOCUMENTS_ANSWER, insufficientEvidence: true, citedIds: [] };
  } else {
    evidence = await withProviderErrors(() => retrieve({ userId, query: retrievalQuery, documentIds: scope }), requestId);
    const forModel: EvidenceForModel[] = evidence.map((e, i) => ({
      id: `S${i + 1}`,
      documentName: e.documentName,
      pageStart: e.pageStart,
      pageEnd: e.pageEnd,
      content: e.content,
    }));
    result = evidence.length
      ? await withProviderErrors(() => generateAnswer(input.question, forModel, history, requestId), requestId)
      : { answer: INSUFFICIENT_ANSWER, insufficientEvidence: true, citedIds: [] };
  }

  const evidenceById = new Map(evidence.map((e, i) => [`S${i + 1}`, e]));

  // Persist atomically, but only if every source shown to the model is still valid.
  const saved = await db.transaction(async (tx) => {
    const docIds = [...new Set(evidence.map((e) => e.documentId))].sort();
    if (docIds.length) {
      // Same lock order (by id) as replace/delete, which take FOR UPDATE on these rows.
      const { rows } = await tx.execute<{ id: string; active_version_id: string | null }>(
        sql`SELECT id, active_version_id FROM documents
            WHERE id = ANY(${sql.param(docIds)}::uuid[]) AND user_id = ${userId} AND status = 'READY' AND deleted_at IS NULL
            ORDER BY id FOR SHARE`,
      );
      const active = new Map(rows.map((r) => [r.id, r.active_version_id]));
      const stillValid = evidence.every((e) => active.get(e.documentId) === e.versionId);
      if (!stillValid) {
        logger.warn({ requestId, conversationId }, 'discarding answer: sources changed during generation');
        throw new HttpError(409, 'SOURCES_CHANGED', 'A source document changed while answering. Please ask again.');
      }
    }
    const [convo] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, conversation.id))
      .for('share');
    if (!convo) throw notFound('Conversation');

    const now = Date.now();
    const [userMsg] = await tx
      .insert(messages)
      .values({ conversationId, role: 'user', content: input.question, createdAt: new Date(now) })
      .returning();
    const [assistantMsg] = await tx
      .insert(messages)
      .values({
        conversationId,
        role: 'assistant',
        content: result.answer,
        insufficientEvidence: result.insufficientEvidence,
        createdAt: new Date(now + 1),
      })
      .returning();
    const cited = result.citedIds.map((id) => [id, evidenceById.get(id)!] as const);
    if (cited.length) {
      await tx.insert(messageSources).values(
        cited.map(([evidenceId, e]) => ({
          messageId: assistantMsg!.id,
          evidenceId,
          documentId: e.documentId,
          versionId: e.versionId,
          chunkId: e.chunkId,
          pageStart: e.pageStart,
          pageEnd: e.pageEnd,
        })),
      );
    }
    const title = conversation.title === 'New chat' ? input.question.slice(0, 80) : conversation.title;
    await tx.update(conversations).set({ title, updatedAt: new Date() }).where(eq(conversations.id, conversationId));
    return { userMsg: userMsg!, assistantMsg: assistantMsg! };
  });

  logger.info(
    {
      requestId,
      conversationId,
      evidence: evidence.length,
      cited: result.citedIds.length,
      insufficientEvidence: result.insufficientEvidence,
    },
    'question answered',
  );
  const citations = await loadCitations(userId, [saved.assistantMsg]);
  return {
    userMessage: toMessage(saved.userMsg),
    assistantMessage: toMessage(saved.assistantMsg, citations.get(saved.assistantMsg.id)),
  };
}
