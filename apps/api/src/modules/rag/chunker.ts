import type { Block } from './parser.js';
import { countTokens, splitByTokens } from './tokens.js';

/**
 * Semantic chunking. Blocks become units (heading, sentence groups, table rows);
 * units are packed into chunks up to `maxTokens`, never splitting a unit. Each
 * chunk repeats its section heading and, for every run of table rows, the table's
 * column header, so split tables stay interpretable. Trailing prose units of a
 * chunk (up to `overlapTokens`) are repeated at the start of the next chunk.
 */

export interface ChunkOptions {
  maxTokens: number;
  overlapTokens: number;
}

/** Maps a character offset in chunk content to the page it came from. */
export interface PageSpan {
  offset: number;
  page: number;
}

export interface Chunk {
  index: number;
  content: string;
  tokenCount: number;
  pageStart: number;
  pageEnd: number;
  metadata: { section?: string; hasTable: boolean; pageSpans: PageSpan[] };
}

interface Unit {
  kind: 'heading' | 'text' | 'row';
  text: string;
  page: number;
  tokens: number;
  section?: string;
  tableId?: number;
  /** Units from the same paragraph are joined with spaces when rendered. */
  paragraphId?: number;
  tableHeader?: string;
}

/** Sentence-ish pieces; punctuation inside tokens ("$10.50", "v2.1") does not split. */
export const SENTENCE = /.+?(?:[.!?]+(?=\s|$)|$)/gs;

const formatRow = (headers: string[], cells: string[]) =>
  cells.map((c, i) => `${headers[i] || `Column ${i + 1}`}: ${c || '—'}`).join(' | ');

function* toUnits(blocks: Block[], maxTokens: number): Generator<Unit> {
  let section: string | undefined;
  let tableId = 0;
  let paragraphId = 0;
  // Leave room for the repeated section/table header lines.
  const budget = Math.max(50, Math.floor(maxTokens * 0.75));

  for (const block of blocks) {
    if (block.type === 'heading') {
      section = block.text;
      yield { kind: 'heading', text: block.text, page: block.page, tokens: countTokens(block.text), section };
    } else if (block.type === 'paragraph') {
      // One unit per sentence so overlap and packing work at sentence granularity.
      paragraphId++;
      const sentences = block.text.match(SENTENCE)?.map((s) => s.trim()).filter(Boolean) ?? [block.text];
      for (const sentence of sentences) {
        for (const piece of countTokens(sentence) > budget ? splitByTokens(sentence, budget) : [sentence]) {
          const text = piece.trim();
          if (text) yield { kind: 'text', text, page: block.page, tokens: countTokens(text), section, paragraphId };
        }
      }
    } else {
      tableId++;
      const tableHeader = `Table columns: ${block.headers.join(' | ')}`;
      for (const row of block.rows) {
        let text = formatRow(block.headers, row.cells);
        if (countTokens(text) > budget) text = splitByTokens(text, budget)[0]!;
        yield { kind: 'row', text, page: row.page, tokens: countTokens(text), section, tableId, tableHeader };
      }
    }
  }
}

const NEWLINE = '\n';

function render(units: Unit[]): Pick<Chunk, 'content' | 'metadata'> {
  let content = '';
  const spans: PageSpan[] = [];
  const push = (text: string, page: number, separator = NEWLINE) => {
    if (content) content += separator;
    spans.push({ offset: content.length, page });
    content += text;
  };
  const section = units.find((u) => u.section)?.section;
  if (section && units[0]?.kind !== 'heading') push(`Section: ${section}`, units[0]!.page);
  let previous: Unit | undefined;
  for (const unit of units) {
    if (unit.kind === 'row' && (previous?.kind !== 'row' || previous.tableId !== unit.tableId)) push(unit.tableHeader!, unit.page);
    const sameParagraph = unit.paragraphId !== undefined && previous?.paragraphId === unit.paragraphId;
    push(unit.text, unit.page, sameParagraph ? ' ' : NEWLINE);
    previous = unit;
  }
  return { content, metadata: { section, hasTable: units.some((u) => u.kind === 'row'), pageSpans: spans } };
}

export function chunkBlocks(blocks: Block[], options: ChunkOptions): Chunk[] {
  return [...iterateChunks(blocks, options)];
}

export function* iterateChunks(blocks: Block[], { maxTokens, overlapTokens }: ChunkOptions): Generator<Chunk> {
  const units = toUnits(blocks, maxTokens);
  let index = 0;
  let current: Unit[] = [];
  let currentTokens = 0;
  const headerAllowance = (u: Unit) => (u.kind === 'row' ? countTokens(u.tableHeader!) : 0) + 12;

  for (const unit of units) {
    // Start a new chunk on a heading once the current one has meaningful content.
    const breakForHeading = unit.kind === 'heading' && currentTokens > maxTokens * 0.5;
    if (current.length && (currentTokens + unit.tokens + headerAllowance(unit) > maxTokens || breakForHeading)) {
      yield makeChunk(current, index++);
      // Overlap: carry trailing prose (not headings/rows, which are repeated via headers).
      const carry: Unit[] = [];
      let carried = 0;
      for (let i = current.length - 1; i >= 0 && !breakForHeading; i--) {
        const u = current[i]!;
        if (u.kind !== 'text' || carried + u.tokens > overlapTokens) break;
        carry.unshift(u);
        carried += u.tokens;
      }
      current = carry;
      currentTokens = carried;
    }
    current.push(unit);
    currentTokens += unit.tokens;
  }
  if (current.length) yield makeChunk(current, index++);

}

function makeChunk(group: Unit[], index: number): Chunk {
  const { content, metadata } = render(group);
  const pages = group.map((u) => u.page);
  return {
    index,
    content,
    tokenCount: countTokens(content),
    pageStart: Math.min(...pages),
    pageEnd: Math.max(...pages),
    metadata,
  };
}

/** Page for a character offset within chunk content, using recorded spans. */
export function pageAtOffset(spans: PageSpan[] | undefined, offset: number, fallback: number): number {
  let page = fallback;
  for (const span of spans ?? []) {
    if (span.offset <= offset) page = span.page;
    else break;
  }
  return page;
}
