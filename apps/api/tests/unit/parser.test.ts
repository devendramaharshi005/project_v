import { describe, expect, it } from 'vitest';
import { layoutBlocks, type RawPage, type TextItem } from '../../src/modules/rag/parser.js';

const t = (text: string, x: number, y: number, fontSize = 10): TextItem => ({ text, x, y, width: text.length * fontSize * 0.5, fontSize });

describe('layoutBlocks', () => {
  it('detects headings, merges paragraph lines and ignores page numbers', () => {
    const pages: RawPage[] = [
      {
        pageNumber: 1,
        items: [t('Termination', 50, 700, 16), t('Either party may end this', 50, 670), t('agreement with notice.', 50, 656), t('Page 1', 290, 30)],
      },
    ];
    expect(layoutBlocks(pages)).toEqual([
      { type: 'heading', page: 1, text: 'Termination' },
      { type: 'paragraph', page: 1, text: 'Either party may end this agreement with notice.' },
    ]);
  });

  it('reconstructs a table, including empty cells, and continues it on the next page', () => {
    const header = (y: number) => [t('Plan', 50, y), t('Price', 200, y), t('Storage', 320, y)];
    const pages: RawPage[] = [
      {
        pageNumber: 1,
        items: [t('Pricing', 50, 720, 16), ...header(700), t('Basic', 50, 684), t('$10', 200, 684), t('5 GB', 320, 684), t('Pro', 50, 668), t('$25', 200, 668)],
      },
      {
        // Continuation without a header row.
        pageNumber: 2,
        items: [t('Max', 50, 740), t('$99', 200, 740), t('1 TB', 320, 740), t('Team', 50, 724), t('$49', 200, 724), t('250 GB', 320, 724), t('After the table.', 50, 690)],
      },
    ];
    const blocks = layoutBlocks(pages);
    const table = blocks.find((b) => b.type === 'table');
    expect(table).toEqual({
      type: 'table',
      page: 1,
      headers: ['Plan', 'Price', 'Storage'],
      rows: [
        { cells: ['Basic', '$10', '5 GB'], page: 1 },
        { cells: ['Pro', '$25', ''], page: 1 },
        { cells: ['Max', '$99', '1 TB'], page: 2 },
        { cells: ['Team', '$49', '250 GB'], page: 2 },
      ],
    });
    expect(blocks.filter((b) => b.type === 'table')).toHaveLength(1);
    expect(blocks.at(-1)).toEqual({ type: 'paragraph', page: 2, text: 'After the table.' });
  });

  it('drops a repeated header row on a continuation page', () => {
    const row = (y: number, a: string, b: string) => [t(a, 50, y), t(b, 250, y)];
    const pages: RawPage[] = [
      { pageNumber: 1, items: [...row(700, 'Name', 'Value'), ...row(684, 'alpha', '1')] },
      { pageNumber: 2, items: [...row(740, 'Name', 'Value'), ...row(724, 'beta', '2')] },
    ];
    const [table] = layoutBlocks(pages);
    expect(table).toMatchObject({ headers: ['Name', 'Value'], rows: [{ cells: ['alpha', '1'] }, { cells: ['beta', '2'] }] });
  });

  it('reads two-column prose column by column instead of as a table', () => {
    const col = (x: number, name: string) =>
      Array.from({ length: 12 }, (_, i) => t(`${name} column sentence number ${i} continues here`, x, 700 - i * 14));
    const blocks = layoutBlocks([{ pageNumber: 1, items: [t('A Full Width Title Across Both Columns Of This Page', 120, 730, 16), ...col(40, 'Left'), ...col(320, 'Right')] }]);
    expect(blocks.some((b) => b.type === 'table')).toBe(false);
    const text = blocks.map((b) => (b.type === 'table' ? '' : b.text)).join(' ');
    expect(text.indexOf('Full Width')).toBeLessThan(text.indexOf('Left column sentence number 0'));
    expect(text.indexOf('Left column sentence number 11')).toBeLessThan(text.indexOf('Right column sentence number 0'));
  });
});
