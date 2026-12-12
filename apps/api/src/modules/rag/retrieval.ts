import { routeFilings, financialRows, financialRelevance, filingExcerpt, type Filing } from './filings.js';
import { env, useLocalEmbeddings } from '../../config/env.js';
import { pool } from '../../database/client.js';
import { embedQuery } from './embeddings.js';
import { countTokens } from './tokens.js';
import type { PageSpan } from './chunker.js';

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentName: string;
  versionId: string;
  pageStart: number;
  pageEnd: number;
  content: string;
  pageSpans: PageSpan[];
  score: number;
}

/** Reciprocal rank fusion: score(d) = sum over lists of 1 / (k + rank). Ranks are 1-based. */
export function reciprocalRankFusion(lists: string[][], k: number): { id: string; score: number }[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/** Content words as an OR query for websearch_to_tsquery (values are bound, never interpolated). */
export function keywordQuery(text: string): string {
  const terms = (text.match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? [])
    .map((t) => t.replace(/[._-]+$/, ''))
    .filter((t) => t && !/^(or|and|not)$/i.test(t));
  return [...new Set(terms)].slice(0, 32).join(' or ');
}

/**
 * Eligibility is applied INSIDE each ranking query, before ORDER BY/LIMIT: only
 * chunks of the caller's own, non-deleted, READY documents, and only of each
 * document's active version (optionally restricted to a validated subset).
 */
const ELIGIBLE = `
  eligible AS (
    SELECT d.id AS document_id, d.name, d.active_version_id AS version_id
    FROM documents d
    WHERE d.user_id = $1
      AND d.status = 'READY'
      AND d.deleted_at IS NULL
      AND d.active_version_id IS NOT NULL
      AND ($2::uuid[] IS NULL OR d.id = ANY($2::uuid[]))
  )`;

export async function retrieve(params: {
  userId: string;
  query: string;
  documentIds?: string[];
}): Promise<RetrievedChunk[]> {
  const scope = params.documentIds?.length ? params.documentIds : null;
  const covers = await pool.query<Filing>(
    `WITH ${ELIGIBLE}
     SELECT e.document_id, e.name, left(c.content, 1600) AS cover
     FROM eligible e JOIN chunks c ON e.version_id=c.version_id AND c.chunk_index=0
     WHERE e.name ~* '20[0-9]{2}[ ._-]+Q[1-4]'`,
    [params.userId, scope],
  );
  const target = routeFilings(params.query, covers.rows);
  const docFilter = target.length ? target : scope;
  const column = useLocalEmbeddings ? 'bge_embedding' : 'embedding';
  const vector = await embedQuery(params.query);
  const kw = keywordQuery(params.query);

  if (target.length) {
    const relevance = financialRelevance(params.query);
    const candidates = await pool.query<{
      id: string; document_id: string; name: string; version_id: string; page_start: number;
      page_end: number; content: string; metadata: { pageSpans?: PageSpan[] }; rank: string;
    }>(`WITH ${ELIGIBLE}, scored AS (
      SELECT c.id, e.document_id, e.name, c.version_id, c.page_start, c.page_end, c.content, c.metadata,
        row_number() OVER (PARTITION BY e.document_id ORDER BY c.${column} <=> $3::vector, c.id) AS vr,
        row_number() OVER (PARTITION BY e.document_id ORDER BY
          ts_rank_cd(c.search_vector, websearch_to_tsquery('english',$4)) DESC, c.id) AS kr
      FROM chunks c JOIN eligible e ON c.version_id=e.version_id
    ) SELECT *, (1.0/(10+vr) + 1.0/(10+kr)) AS rank FROM scored WHERE vr <= 24 OR kr <= 24`,
    [params.userId, docFilter, JSON.stringify(vector), kw]);
    const ranked = candidates.rows.map((row) => ({ ...row, content: financialRows(row.content) })).map((row) => ({
      row, score: 65 * Number(row.rank) + relevance(row.content)
        + Math.max(...row.content.split('\n').map(relevance)),
    })).sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
    const first = target.map((id) => ranked.find((r) => r.row.document_id === id)).filter((r) => r !== undefined);
    const results: RetrievedChunk[] = [];
    let remaining = env.MAX_CONTEXT_TOKENS;
    for (const {row, score} of [...first, ...ranked.filter((r) => !first.includes(r))]) {
      if (results.length >= env.RETRIEVAL_FINAL_K || remaining < 40) break;
      const content = filingExcerpt(row.content, relevance, Math.min(remaining, results.length < Math.max(2, first.length) ? 490 : 340));
      if (!content) continue;
      remaining -= countTokens(content);
      results.push({
        chunkId: row.id, documentId: row.document_id, documentName: row.name,
        versionId: row.version_id, pageStart: row.page_start, pageEnd: row.page_end,
        content, pageSpans: [], score,
      });
    }
    return results;
  }

  const ranked = await pool.query<{ src: 'v' | 'k'; id: string }>(
    `WITH ${ELIGIBLE},
     vec AS (
       SELECT c.id FROM chunks c JOIN eligible e ON e.version_id = c.version_id
       WHERE c.${column} IS NOT NULL
       ORDER BY c.${column} <=> $3::vector, c.id
       LIMIT $4
     ),
     kw AS (
       SELECT c.id FROM chunks c JOIN eligible e ON e.version_id = c.version_id,
            websearch_to_tsquery('english', $5) q
       WHERE $5 <> '' AND c.search_vector @@ q
       ORDER BY ts_rank_cd(c.search_vector, q) DESC, c.id
       LIMIT $6
     )
     SELECT 'v' AS src, id FROM vec
     UNION ALL
     SELECT 'k' AS src, id FROM kw`,
    [params.userId, docFilter, `[${vector.join(',')}]`, env.RETRIEVAL_VECTOR_TOP_K, kw, env.RETRIEVAL_KEYWORD_TOP_K],
  );
  // UNION ALL of two ordered CTEs preserves each CTE's order in practice, but be explicit:
  const vecIds = ranked.rows.filter((r) => r.src === 'v').map((r) => r.id);
  const kwIds = ranked.rows.filter((r) => r.src === 'k').map((r) => r.id);
  const fused = reciprocalRankFusion([vecIds, kwIds], env.RRF_K).slice(0, env.RETRIEVAL_FINAL_K);
  if (!fused.length) return [];

  // Re-apply eligibility when loading content (defence in depth).
  const details = await pool.query<{
    id: string;
    document_id: string;
    name: string;
    version_id: string;
    page_start: number;
    page_end: number;
    content: string;
    metadata: { pageSpans?: PageSpan[] };
  }>(
    `WITH ${ELIGIBLE}
     SELECT c.id, e.document_id, e.name, c.version_id, c.page_start, c.page_end, c.content, c.metadata
     FROM chunks c JOIN eligible e ON e.version_id = c.version_id
     WHERE c.id = ANY($3::uuid[])`,
    [params.userId, docFilter, fused.map((f) => f.id)],
  );
  const byId = new Map(details.rows.map((r) => [r.id, r]));

  // Bounded context: keep fused order, skip chunks that would exceed the token budget.
  const out: RetrievedChunk[] = [];
  let budget = env.MAX_CONTEXT_TOKENS;
  for (const { id, score } of fused) {
    const row = byId.get(id);
    if (!row) continue;
    const tokens = countTokens(row.content);
    if (tokens > budget) continue;
    budget -= tokens;
    out.push({
      chunkId: row.id,
      documentId: row.document_id,
      documentName: row.name,
      versionId: row.version_id,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      content: row.content,
      pageSpans: row.metadata?.pageSpans ?? [],
      score,
    });
  }
  return out;
}
