import { expect, it } from 'vitest';
import { financialRows, routeFilings } from '../../src/modules/rag/filings.js';

const files = [1, 2, 3].map((i) => ({
  name: `2025 Q${i} ZZ.pdf`, document_id: String(i),
  cover: 'Form 10-Q Commission File Number: 001-123 Zenith Corporation',
}));

it('uses issuer, named period, latest or history without including unrelated files', () => {
  expect(routeFilings('What did Zenith report in the second quarter of 2025?', files)).toEqual(['2']);
  expect(routeFilings('Latest ZZ revenue across segments?', files)).toEqual(['3']);
  expect(routeFilings('Compare Zenith’s most recent quarter to previous ones', files)).toEqual(['3', '2', '1']);
  expect(routeFilings('When did Aurora increase sales?', files)).toEqual([]);
});

it('separates mislabeled numeric row keys and preserves genuine headers', () => {
  expect(financialRows('Table columns: Sales | 1,234 | 5,678\nSales: Costs | 1,234: 123 | 5,678: 456'))
    .toEqual('Sales 1,234 5,678\nCosts 123 456');
  const table = 'Table columns: Metric | 2024 | 2025\nMetric: Costs | 2024: 123 | 2025: 456';
  expect(financialRows(table)).toEqual(table);
});

it('drops only placeholder currency symbols and keeps missing amounts', () => {
  expect(financialRows('Table columns: Sales | $ | 1,234 | $ | 5,678\nSales: Rate | $: — | 1,234: 15% | $: — | 5,678: —'))
    .toContain('Rate 15% —');
});
