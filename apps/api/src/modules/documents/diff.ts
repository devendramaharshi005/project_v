import type { DiffLine } from '@di/shared';
import { SENTENCE } from '../rag/chunker.js';

/** Splits chunk contents into clean ordered sentence/row lines, stripping overlap duplicates. */
export function extractLinesFromChunks(chunkContents: string[]): string[] {
  const out: string[] = [];
  for (const content of chunkContents) {
    const rawLines = content
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const expanded: string[] = [];
    for (const line of rawLines) {
      if (line.startsWith('Section: ') || line.startsWith('Table columns: ')) {
        expanded.push(line);
        continue;
      }
      const sentences = line.match(SENTENCE)?.map((s) => s.trim()).filter(Boolean) ?? [line];
      expanded.push(...sentences);
    }

    // Drop synthetic repeated section/table prefix if it already appeared right before, then strip overlap.
    let start = 0;
    while (start < expanded.length && out.includes(expanded[start]!) && (expanded[start]!.startsWith('Section: ') || expanded[start]!.startsWith('Table columns: '))) {
      start++;
    }
    const candidate = expanded.slice(start);
    const maxOverlap = Math.min(out.length, candidate.length, 20);
    let overlap = 0;
    for (let k = maxOverlap; k >= 1; k--) {
      let matches = true;
      for (let i = 0; i < k; i++) {
        if (out[out.length - k + i] !== candidate[i]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        overlap = k;
        break;
      }
    }
    out.push(...candidate.slice(overlap));
  }
  return out;
}

const normalizeLine = (line: string) => line.toLowerCase().replace(/\s+/g, ' ').trim();

export function normalizeBaseName(filename: string): string {
  return filename
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/(?:[-_ ]+v\d+|[-_ ]*\(\d+\)|[-_ ]+copy)+$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function multisetDice(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const counts = new Map<string, number>();
  for (const item of a) counts.set(item, (counts.get(item) ?? 0) + 1);
  let overlap = 0;
  for (const item of b) {
    const c = counts.get(item) ?? 0;
    if (c > 0) {
      overlap++;
      counts.set(item, c - 1);
    }
  }
  return (2 * overlap) / (a.length + b.length);
}

function wordShingles(lines: string[], k = 3): string[] {
  const words = lines
    .join(' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < k) return words;
  const shingles: string[] = [];
  for (let i = 0; i <= words.length - k; i++) {
    shingles.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  }
  return shingles;
}

/** Computes content similarity in [0, 1] combining line Dice and 3-word shingle Dice. */
export function computeContentSimilarity(oldLines: string[], newLines: string[]): number {
  const normOld = oldLines.map(normalizeLine).filter(Boolean);
  const normNew = newLines.map(normalizeLine).filter(Boolean);
  if (!normOld.length || !normNew.length) return 0;
  const lineSim = multisetDice(normOld, normNew);
  const shingleSim = multisetDice(wordShingles(normOld), wordShingles(normNew));
  return Math.min(1, Math.max(lineSim, shingleSim));
}

export function isPotentialVersionMatch(similarity: number, oldName: string, newName: string): boolean {
  if (similarity >= 0.4) return true;
  return normalizeBaseName(oldName) === normalizeBaseName(newName) && similarity >= 0.15;
}

export interface LineDiffSummary {
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
  diffPreview: DiffLine[];
  diffTruncated: boolean;
}

function lcsDiff(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  // Flat Int32Array DP table for fast LCS on bounded slices.
  const dp = new Int32Array((n + 1) * (m + 1));
  const width = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1]! + 1;
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i]! });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      out.push({ type: 'removed', text: a[i]! });
      i++;
    } else {
      out.push({ type: 'added', text: b[j]! });
      j++;
    }
  }
  while (i < n) out.push({ type: 'removed', text: a[i++]! });
  while (j < m) out.push({ type: 'added', text: b[j++]! });
  return out;
}

/** Computes a bounded line-level diff with surrounding context hunks. */
export function computeLineDiff(oldLines: string[], newLines: string[], maxPreviewLines = 60): LineDiffSummary {
  // Trim identical prefix/suffix first so even large PDFs with small edits use tiny DP tables.
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  let middleDiff: DiffLine[];
  if (midOld.length * midNew.length <= 250_000) {
    middleDiff = lcsDiff(midOld, midNew);
  } else {
    // Fallback for very large changed regions: show bounded prefix of removed/added lines.
    middleDiff = [
      ...midOld.slice(0, 200).map((text): DiffLine => ({ type: 'removed', text })),
      ...midNew.slice(0, 200).map((text): DiffLine => ({ type: 'added', text })),
    ];
  }

  const full: DiffLine[] = [
    ...oldLines.slice(0, prefix).map((text): DiffLine => ({ type: 'same', text })),
    ...middleDiff,
    ...oldLines.slice(oldLines.length - suffix).map((text): DiffLine => ({ type: 'same', text })),
  ];

  let addedLines = 0;
  let removedLines = 0;
  let unchangedLines = 0;
  for (const d of full) {
    if (d.type === 'added') addedLines++;
    else if (d.type === 'removed') removedLines++;
    else unchangedLines++;
  }

  // Keep only changed lines plus 1 context line around each change.
  const keep = new Array<boolean>(full.length).fill(false);
  for (let i = 0; i < full.length; i++) {
    if (full[i]!.type !== 'same') {
      if (i > 0) keep[i - 1] = true;
      keep[i] = true;
      if (i + 1 < full.length) keep[i + 1] = true;
    }
  }

  const hunks = full.filter((_, i) => keep[i]);
  const diffTruncated = hunks.length > maxPreviewLines;
  const diffPreview = hunks.slice(0, maxPreviewLines);

  return { addedLines, removedLines, unchangedLines, diffPreview, diffTruncated };
}
