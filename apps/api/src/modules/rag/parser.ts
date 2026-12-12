import { createRequire } from 'node:module';
import path from 'node:path';
import { recognizePage } from './ocr.js';

/**
 * Page-aware PDF extraction with lightweight layout reconstruction:
 * text items -> lines -> cells (split on wide horizontal gaps) -> blocks
 * (headings, paragraphs, tables). Tables keep header/row/column structure
 * and may continue across pages. Pure layout logic lives in layoutBlocks()
 * so it can be unit-tested without PDFs.
 */

export interface TextItem {
  text: string;
  x: number;
  y: number; // baseline, PDF user space (grows upwards)
  width: number;
  fontSize: number;
}

export interface RawPage {
  pageNumber: number;
  items: TextItem[];
}

export interface TableRow {
  cells: string[];
  page: number;
}

export type Block =
  | { type: 'heading'; page: number; text: string }
  | { type: 'paragraph'; page: number; text: string }
  | { type: 'table'; page: number; headers: string[]; rows: TableRow[] };

type TableBlock = Extract<Block, { type: 'table' }>;

export interface ParsedPdf {
  pageCount: number;
  blocks: Block[];
}

/** Errors that will never succeed on retry; message is safe to show to the user. */
export class PdfProcessingError extends Error {
  constructor(
    message: string,
    readonly permanent = true,
  ) {
    super(message);
    this.name = 'PdfProcessingError';
  }
}

const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
const standardFontDataUrl = path.join(pdfjsRoot, 'standard_fonts') + path.sep;

export async function extractPages(data: Uint8Array, maxPages: number, beforeOcr?: () => Promise<void>): Promise<RawPage[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let pdf: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>;
  try {
    pdf = await pdfjs.getDocument({
      data,
      useSystemFonts: false,
      standardFontDataUrl,
      verbosity: 0,
    }).promise;
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === 'PasswordException') throw new PdfProcessingError('This PDF is encrypted or password-protected and cannot be indexed.');
    if (name === 'InvalidPDFException') throw new PdfProcessingError('This file is corrupt or not a valid PDF.');
    throw new PdfProcessingError('This PDF could not be opened. It may be corrupt or use unsupported features.');
  }
  try {
    if (pdf.numPages > maxPages) {
      throw new PdfProcessingError(`This PDF has ${pdf.numPages} pages; the limit is ${maxPages}.`);
    }
    const pages: RawPage[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const items: TextItem[] = [];
      for (const it of content.items) {
        if (!('str' in it) || !it.str.trim()) continue;
        const [a, b, , , x, y] = it.transform as number[];
        const fontSize = Math.hypot(a ?? 0, b ?? 0) || it.height || 10;
        items.push({ text: it.str, x: x ?? 0, y: y ?? 0, width: it.width, fontSize });
      }
      try {
        // Only the background worker opts into OCR. A lone page number is not a text layer.
        if (beforeOcr && (items.length === 0 || /^(?:page\s*)?\d+(?:\s*of\s*\d+)?$/i.test(items.map((item) => item.text).join(' ').trim()))) {
          await beforeOcr();
          const words = await recognizePage(pdf, page);
          if (words.length) {
            pages.push({ pageNumber: n, items: words });
            continue;
          }
        }
        pages.push({ pageNumber: n, items });
      } finally {
        page.cleanup();
      }
    }
    return pages;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

export async function parsePdf(data: Uint8Array, maxPages: number, beforeOcr?: () => Promise<void>): Promise<ParsedPdf> {
  const pages = await extractPages(data, maxPages, beforeOcr);
  const blocks = layoutBlocks(pages);
  const textChars = blocks.reduce((n, b) => n + (b.type === 'table' ? b.rows.length * 10 : b.text.length), 0);
  if (textChars < 20) {
    throw new PdfProcessingError(
      'No extractable text found. Try a clearer scan with readable printed text.',
    );
  }
  return { pageCount: pages.length, blocks };
}

// ---------------- Layout (pure) ----------------

interface Segment {
  x: number;
  end: number;
  text: string;
}

interface Line {
  y: number;
  fontSize: number;
  segments: Segment[];
}

const PAGE_FURNITURE = /^(page\s+)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i;

function buildLines(items: TextItem[]): Line[] {
  const sorted = [...items].sort((p, q) => q.y - p.y || p.x - q.x);
  const rows: TextItem[][] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    const ref = row?.[0];
    if (row && ref && Math.abs(ref.y - item.y) <= Math.max(2, Math.min(ref.fontSize, item.fontSize) * 0.45)) row.push(item);
    else rows.push([item]);
  }
  return rows.map((row) => {
    row.sort((p, q) => p.x - q.x);
    const fontSize = Math.max(...row.map((i) => i.fontSize));
    const segments: Segment[] = [];
    for (const item of row) {
      const seg = segments[segments.length - 1];
      const gap = seg ? item.x - seg.end : Infinity;
      if (seg && gap < fontSize * 1.5) {
        const needsSpace = gap > fontSize * 0.1 && !seg.text.endsWith(' ') && !item.text.startsWith(' ');
        seg.text += (needsSpace ? ' ' : '') + item.text;
        seg.end = Math.max(seg.end, item.x + item.width);
      } else {
        segments.push({ x: item.x, end: item.x + item.width, text: item.text });
      }
    }
    for (const s of segments) s.text = s.text.replace(/\s+/g, ' ').trim();
    return { y: row[0]!.y, fontSize, segments: segments.filter((s) => s.text) };
  });
}

/**
 * Splits a two-column prose page into groups in reading order (left column, then
 * right), cut at full-width lines. Returns the page as one group otherwise.
 * "Prose" means long lines on both sides of a gutter, so tables with short cells
 * are left intact for table reconstruction.
 */
function readingOrder(items: TextItem[]): TextItem[][] {
  if (items.length === 0) return [items];
  const minX = Math.min(...items.map((i) => i.x));
  const width = Math.max(...items.map((i) => i.x + i.width)) - minX;
  const middle = minX + width / 2;
  let gutter = middle;
  let crossing = items.filter((i) => i.x < middle && i.x + i.width > middle);
  for (let g = minX + width * 0.35; g <= minX + width * 0.65; g += 2) {
    const c = items.filter((i) => i.x < g && i.x + i.width > g);
    if (c.length < crossing.length || (c.length === crossing.length && Math.abs(g - middle) < Math.abs(gutter - middle))) {
      gutter = g;
      crossing = c;
    }
  }
  const sameRow = (a: TextItem, b: TextItem) => Math.abs(a.y - b.y) <= Math.max(2, Math.min(a.fontSize, b.fontSize) * 0.45);
  const full = items.filter((i) => crossing.some((c) => sameRow(i, c)));
  const rest = items.filter((i) => !full.includes(i));
  const left = rest.filter((i) => i.x + i.width <= gutter);
  const right = rest.filter((i) => i.x >= gutter);
  const isProse = (side: TextItem[]) => {
    const lengths = buildLines(side).map((l) => l.segments.reduce((n, seg) => n + seg.text.length, 0));
    return lengths.length >= 10 && median(lengths) >= 30;
  };
  if (crossing.length > items.length * 0.1 || !isProse(left) || !isProse(right)) return [items];

  const groups: TextItem[][] = [];
  let top = Infinity;
  for (const line of [...buildLines(full), { y: -Infinity }]) {
    const inBand = (i: TextItem) => i.y < top && i.y > line.y;
    groups.push(left.filter(inBand), right.filter(inBand), full.filter((i) => Math.abs(i.y - line.y) <= Math.max(2, i.fontSize * 0.45)));
    top = line.y;
  }
  return groups.filter((g) => g.length > 0);
}

/** Column index for each segment, by horizontal overlap with header columns; null if the line does not fit. */
function assignColumns(line: Line, columns: Segment[]): (number | null)[] | null {
  const used = new Set<number>();
  const result: (number | null)[] = [];
  for (const seg of line.segments) {
    let best = -1;
    let bestScore = -Infinity;
    columns.forEach((col, i) => {
      const left = i === 0 ? -Infinity : (columns[i - 1]!.end + col.x) / 2;
      const right = i === columns.length - 1 ? Infinity : (col.end + columns[i + 1]!.x) / 2;
      const overlap = Math.min(seg.end, right) - Math.max(seg.x, left);
      if (overlap > bestScore) {
        bestScore = overlap;
        best = i;
      }
    });
    if (best < 0 || bestScore <= 0 || used.has(best)) return null;
    used.add(best);
    result.push(best);
  }
  return result;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 10;
}

export function layoutBlocks(pages: RawPage[]): Block[] {
  const blocks: Block[] = [];
  // Table still open at the end of the previous page (candidate for continuation).
  let openTable: TableBlock | null = null;
  let openColumns: Segment[] | null = null;

  for (const page of pages) {
    const lines = readingOrder(page.items).flatMap(buildLines).filter(
      (l) => l.segments.length > 0 && !(l.segments.length === 1 && PAGE_FURNITURE.test(l.segments[0]!.text)),
    );
    const bodySize = median(lines.map((l) => l.fontSize));
    let paragraph: { text: string; lastY: number; fontSize: number } | null = null;
    let table: TableBlock | null = null;
    let columns: Segment[] | null = null;
    let firstBlockOnPage = true;

    const flushParagraph = () => {
      if (paragraph) blocks.push({ type: 'paragraph', page: page.pageNumber, text: paragraph.text });
      paragraph = null;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const cells = line.segments;

      // Continue an open table on this page.
      if (table && columns && cells.length >= 2) {
        const cols = assignColumns(line, columns);
        if (cols) {
          const row = new Array<string>(columns.length).fill('');
          cols.forEach((c, k) => (row[c!] = cells[k]!.text));
          table.rows.push({ cells: row, page: page.pageNumber });
          continue;
        }
      }
      table = null;
      columns = null;

      // Start of a table: a multi-cell line followed by another line that fits its columns.
      const next = lines[i + 1];
      if (cells.length >= 2 && next && next.segments.length >= 2 && assignColumns(next, cells)) {
        flushParagraph();
        const headerTexts = cells.map((c) => c.text);
        // Loop-carried state from the previous page; widen explicitly for the type checker.
        const prevTable = openTable as TableBlock | null;
        const prevColumns = openColumns as Segment[] | null;
        if (
          firstBlockOnPage &&
          prevTable &&
          prevColumns &&
          prevColumns.length === cells.length &&
          assignColumns(line, prevColumns) !== null
        ) {
          // Multi-page table: reuse the earlier header; skip a repeated header row.
          table = prevTable;
          columns = prevColumns;
          const repeatedHeader = headerTexts.join('\u0000').toLowerCase() === prevTable.headers.join('\u0000').toLowerCase();
          if (!repeatedHeader) prevTable.rows.push({ cells: headerTexts, page: page.pageNumber });
        } else {
          table = { type: 'table', page: page.pageNumber, headers: headerTexts, rows: [] };
          columns = cells;
          blocks.push(table);
        }
        firstBlockOnPage = false;
        continue;
      }

      const text = cells.map((c) => c.text).join(' ');
      const isHeading = cells.length === 1 && line.fontSize >= bodySize * 1.15 && text.length <= 120;
      if (isHeading) {
        flushParagraph();
        blocks.push({ type: 'heading', page: page.pageNumber, text });
        firstBlockOnPage = false;
        continue;
      }
      const gap = paragraph ? paragraph.lastY - line.y : 0;
      if (paragraph && gap <= line.fontSize * 1.8 && Math.abs(paragraph.fontSize - line.fontSize) < 1) {
        paragraph.text = paragraph.text.endsWith('-') ? paragraph.text.slice(0, -1) + text : `${paragraph.text} ${text}`;
        paragraph.lastY = line.y;
      } else {
        flushParagraph();
        paragraph = { text, lastY: line.y, fontSize: line.fontSize };
      }
      firstBlockOnPage = false;
    }
    flushParagraph();
    // A table that ends the page may continue on the next one.
    const endsWithTable: boolean = table !== null && blocks[blocks.length - 1] === table;
    openTable = endsWithTable ? table : null;
    openColumns = endsWithTable ? columns : null;
  }
  return blocks;
}
