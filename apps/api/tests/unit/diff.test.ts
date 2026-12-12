import { describe, expect, it } from 'vitest';
import { computeContentSimilarity, computeLineDiff, extractLinesFromChunks, isPotentialVersionMatch } from '../../src/modules/documents/diff.js';

describe('document version diff and similarity', () => {
  it('extracts lines and deduplicates chunk overlap', () => {
    const lines = extractLinesFromChunks([
      'Section: Overview\nFirst sentence here. Second sentence here.',
      'Section: Overview\nSecond sentence here.\nThird sentence here.',
    ]);
    expect(lines).toEqual(['Section: Overview', 'First sentence here.', 'Second sentence here.', 'Third sentence here.']);
  });

  it('detects high similarity and pinpoints line changes in diff', () => {
    const v1 = [
      'Master Services Agreement',
      '1. Term and Termination.',
      'Either party must provide 30 days written notice to terminate.',
      '2. Confidentiality.',
      'Confidential information shall be protected for 5 years.',
    ];
    const v2 = [
      'Master Services Agreement',
      '1. Term and Termination.',
      'Either party must provide 60 days written notice to terminate.',
      '2. Confidentiality.',
      'Confidential information shall be protected for 5 years.',
    ];

    const sim = computeContentSimilarity(v1, v2);
    expect(sim).toBeGreaterThan(0.7);
    expect(isPotentialVersionMatch(sim, 'contract-v1.pdf', 'contract-updated.pdf')).toBe(true);

    const diff = computeLineDiff(v1, v2);
    expect(diff.removedLines).toBe(1);
    expect(diff.addedLines).toBe(1);
    expect(diff.unchangedLines).toBe(4);
    expect(diff.diffPreview).toContainEqual({ type: 'removed', text: 'Either party must provide 30 days written notice to terminate.' });
    expect(diff.diffPreview).toContainEqual({ type: 'added', text: 'Either party must provide 60 days written notice to terminate.' });
  });

  it('does not flag unrelated documents even with matching prefixes', () => {
    const handbook = ['Employee Handbook', 'Remote workers receive a monthly internet stipend of $85.'];
    const pricing = ['Pricing Tiers', 'Table columns: Plan | Monthly price', 'Plan: Enterprise | Monthly price: $480.00'];
    const sim = computeContentSimilarity(handbook, pricing);
    expect(sim).toBeLessThan(0.2);
    expect(isPotentialVersionMatch(sim, 'handbook.pdf', 'pricing.pdf')).toBe(false);
  });
});
