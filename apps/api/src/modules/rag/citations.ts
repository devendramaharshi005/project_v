import { modelAnswerSchema } from '@di/shared';
import { pageAtOffset, SENTENCE, type PageSpan } from './chunker.js';
import { contentWords } from './tokens.js';

export type ValidatedAnswer =
  | { ok: true; answer: string; insufficientEvidence: boolean; citedIds: string[] }
  | { ok: false; reason: string };

const MARKER = /\[(S\d{1,3}(?:\s*,\s*S\d{1,3})*)\]/g;

/** Evidence IDs referenced inline, in order of first appearance. */
export function inlineCitationIds(answer: string): string[] {
  const ids: string[] = [];
  for (const m of answer.matchAll(MARKER)) {
    for (const id of m[1]!.split(',').map((s) => s.trim())) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Validates raw model output against the schema and the evidence actually sent.
 * Rejects: non-JSON, schema violations, any cited ID that was not provided
 * (fabricated), and non-abstaining answers without a single inline citation.
 * Passing this check proves citations are well-formed, NOT that they entail the answer.
 */
export function validateModelOutput(raw: string, evidenceIds: ReadonlySet<string>): ValidatedAnswer {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'output is not valid JSON' };
  }
  const parsed = modelAnswerSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: 'output does not match schema' };
  const { answer, insufficientEvidence, citations } = parsed.data;

  const inline = inlineCitationIds(answer);
  const all = [...new Set([...inline, ...citations])];
  const unknown = all.filter((id) => !evidenceIds.has(id));
  if (unknown.length) return { ok: false, reason: `cites unknown evidence ids: ${unknown.join(',')}` };
  if (!answer.trim()) return { ok: false, reason: 'empty answer' };
  if (!insufficientEvidence && inline.length === 0) return { ok: false, reason: 'answer has no inline citations' };

  // Inline markers are what the user sees; IDs only listed in the array are dropped.
  return { ok: true, answer: answer.trim(), insufficientEvidence, citedIds: inline };
}

/**
 * Picks the part of a chunk that best supports the answer text (by word overlap)
 * and the page it came from, so citations point at the actual page.
 */
export function selectExcerpt(
  content: string,
  answer: string,
  spans: PageSpan[] | undefined,
  fallbackPage: number,
  maxChars = 400,
): { excerpt: string; page: number } {
  const target = new Set(contentWords(answer.replace(MARKER, '')));
  const pieces: { text: string; offset: number }[] = [];
  const re = /[^\n]+/g;
  for (const m of content.matchAll(re)) {
    // Split long lines into sentences, tracking offsets.
    const line = m[0];
    for (const s of line.matchAll(SENTENCE)) {
      if (s[0].trim()) pieces.push({ text: s[0].trim(), offset: (m.index ?? 0) + (s.index ?? 0) });
    }
  }
  let best = pieces.find((p) => !/^(Section|Table columns):/.test(p.text)) ?? pieces[0];
  let bestScore = -1;
  for (const p of pieces) {
    if (/^(Section|Table columns):/.test(p.text)) continue;
    const words = contentWords(p.text);
    const score = words.filter((w) => target.has(w)).length / Math.sqrt(words.length + 1);
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  if (!best) return { excerpt: content.slice(0, maxChars), page: fallbackPage };
  const text = best.text.length > maxChars ? `${best.text.slice(0, maxChars - 1)}…` : best.text;
  return { excerpt: text, page: pageAtOffset(spans, best.offset, fallbackPage) };
}
