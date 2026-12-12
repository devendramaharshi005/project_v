import { getEncoding, type Tiktoken } from 'js-tiktoken';

// cl100k_base is the tokenizer used by text-embedding-3-* models.
let encoder: Tiktoken | undefined;
const enc = () => (encoder ??= getEncoding('cl100k_base'));

export function countTokens(text: string): number {
  return enc().encode(text).length;
}

/** Splits text into pieces of at most maxTokens tokens (last resort for oversize sentences). */
export function splitByTokens(text: string, maxTokens: number): string[] {
  const tokens = enc().encode(text);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += maxTokens) out.push(enc().decode(tokens.slice(i, i + maxTokens)));
  return out;
}

const STOPWORDS = new Set(
  'a an and are as at be but by can did do does for from had has have how i if in into is it its me my no not of on or our please so than that the their them then there these they this to tell us was we were what when where which who whom why will with would you your about any also could should may might must shall'.split(
    ' ',
  ),
);

/** Lowercased content words (for lexical overlap heuristics; not for model input). */
export function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}$%.-]*[\p{L}\p{N}%]|[\p{L}\p{N}]/gu) ?? [])
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .filter((w) => !STOPWORDS.has(w));
}
