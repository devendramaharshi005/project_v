import { describe, expect, it } from 'vitest';
import { keywordQuery, reciprocalRankFusion } from '../../src/modules/rag/retrieval.js';

describe('reciprocalRankFusion', () => {
  it('rewards items ranked well in both lists', () => {
    const fused = reciprocalRankFusion([['a', 'b', 'c'], ['c', 'a', 'd']], 60);
    expect(fused.map((f) => f.id)).toEqual(['a', 'c', 'b', 'd']);
    expect(fused[0]!.score).toBeCloseTo(1 / 61 + 1 / 62);
  });

  it('handles empty lists and is deterministic on ties', () => {
    expect(reciprocalRankFusion([[], []], 60)).toEqual([]);
    expect(reciprocalRankFusion([['y'], ['x']], 60).map((f) => f.id)).toEqual(['x', 'y']);
  });
});

describe('keywordQuery', () => {
  it('keeps identifiers and numbers, drops operators and punctuation', () => {
    expect(keywordQuery('What is ORCHID-7741 or "$49.50" -not?')).toBe('What or is or ORCHID-7741 or 49.50');
  });
  it('returns empty for punctuation-only input', () => {
    expect(keywordQuery('?!')).toBe('');
  });
});
