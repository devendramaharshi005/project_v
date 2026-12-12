import { describe, expect, it } from 'vitest';
import { chunkBlocks, pageAtOffset } from '../../src/modules/rag/chunker.js';
import type { Block } from '../../src/modules/rag/parser.js';
import { countTokens } from '../../src/modules/rag/tokens.js';

const para = (page: number, n: number): Block => ({
  type: 'paragraph',
  page,
  text: Array.from({ length: n }, (_, i) => `Sentence ${i} on page ${page} describes item ${i * 7} in detail.`).join(' '),
});

describe('chunkBlocks', () => {
  it('respects the token limit and preserves order and page ranges', () => {
    const blocks: Block[] = [{ type: 'heading', page: 1, text: 'Intro' }, para(1, 60), para(2, 60), para(3, 60)];
    const chunks = chunkBlocks(blocks, { maxTokens: 300, overlapTokens: 40 });
    expect(chunks.length).toBeGreaterThan(3);
    chunks.forEach((c, i) => {
      expect(c.index).toBe(i);
      expect(c.tokenCount).toBeLessThanOrEqual(300);
      expect(c.pageStart).toBeLessThanOrEqual(c.pageEnd);
    });
    expect(chunks[0]!.pageStart).toBe(1);
    expect(chunks.at(-1)!.pageEnd).toBe(3);
  });

  it('repeats the section heading and overlaps trailing sentences', () => {
    const chunks = chunkBlocks([{ type: 'heading', page: 1, text: 'Refund Policy' }, para(1, 80)], {
      maxTokens: 200,
      overlapTokens: 60,
    });
    expect(chunks[1]!.content.startsWith('Section: Refund Policy')).toBe(true);
    const lastSentence = chunks[0]!.content.split(/(?<=\.) /).at(-1)!;
    expect(lastSentence).toMatch(/^Sentence \d+ on page 1/);
    expect(chunks[1]!.content).toContain(lastSentence);
  });

  it('keeps table rows intact and repeats the header when a table is split', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ cells: [`SKU-${1000 + i}`, `$${i}.50`, `${i} units`], page: i < 40 ? 4 : 5 }));
    const chunks = chunkBlocks([{ type: 'table', page: 4, headers: ['SKU', 'Price', 'Stock'], rows }], {
      maxTokens: 250,
      overlapTokens: 50,
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.content).toContain('Table columns: SKU | Price | Stock');
      expect(c.metadata.hasTable).toBe(true);
    }
    const all = chunks.map((c) => c.content).join('\n');
    expect(all).toContain('SKU: SKU-1042 | Price: $42.50 | Stock: 42 units');
    expect(chunks.at(-1)!.pageEnd).toBe(5);
  });

  it('splits an oversized sentence without exceeding the limit', () => {
    const huge = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(' ');
    const chunks = chunkBlocks([{ type: 'paragraph', page: 1, text: huge }], { maxTokens: 300, overlapTokens: 0 });
    for (const c of chunks) expect(countTokens(c.content)).toBeLessThanOrEqual(300);
  });

  it('maps content offsets back to pages', () => {
    const [c] = chunkBlocks([para(2, 2), para(3, 2)], { maxTokens: 800, overlapTokens: 0 });
    const offset = c!.content.indexOf('page 3');
    expect(pageAtOffset(c!.metadata.pageSpans, offset, c!.pageStart)).toBe(3);
    expect(pageAtOffset(c!.metadata.pageSpans, 0, c!.pageStart)).toBe(2);
  });

  it('does not split decimals or identifiers into separate sentences', () => {
    const [c] = chunkBlocks([{ type: 'paragraph', page: 1, text: 'The fee is $10.50 per seat. Version v2.1 applies.' }], {
      maxTokens: 800,
      overlapTokens: 0,
    });
    expect(c!.content).toContain('$10.50 per seat.');
    expect(c!.content).toContain('v2.1 applies.');
  });
});
