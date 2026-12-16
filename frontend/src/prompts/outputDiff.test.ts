import { describe, expect, it } from 'vitest';
import { diffOutputs, flattenOutput } from './outputDiff';

describe('prompt output diff (#446)', () => {
  it('flattens nested objects to dotted paths and keeps arrays as leaves', () => {
    const flat = flattenOutput({ suggestion: { title: { title: 'A', confidence: 0.9 }, tags: ['x', 'y'] } });
    expect(Object.fromEntries(flat)).toEqual({
      'suggestion.title.title': '"A"',
      'suggestion.title.confidence': '0.9',
      'suggestion.tags': '["x","y"]'
    });
    expect(Object.fromEntries(flattenOutput('plain'))).toEqual({ '(root)': '"plain"' });
  });

  it('keeps literal keys distinct from nested paths and root labels', () => {
    const b = { a: { b: 'same' }, '': 1, '(root)': null };
    expect(diffOutputs({ 'a.b': 1, ...b }, { 'a.b': 2, ...b })).toEqual([
      { path: '["a.b"]', left: '1', right: '2' }
    ]);
    expect(diffOutputs({ '(root)': null }, null)).toHaveLength(2);
    expect(diffOutputs({ '': { id: 1 } }, { id: 1 })).toHaveLength(2);
  });

  it('ignores property order in array items but preserves array order', () => {
    expect(diffOutputs([{ a: 1, b: 2 }], [{ b: 2, a: 1 }])).toEqual([]);
    expect(diffOutputs(['a', 'b'], ['b', 'a'])).toHaveLength(1);
  });

  it('reports changed, added and removed fields only', () => {
    const rows = diffOutputs(
      { suggestion: { title: 'A', correspondent: 'ACME', tags: ['x'] } },
      { suggestion: { title: 'B', correspondent: 'ACME', date: '2026-01-01' } }
    );
    expect(rows).toEqual([
      { path: 'suggestion.date', left: null, right: '"2026-01-01"' },
      { path: 'suggestion.tags', left: '["x"]', right: null },
      { path: 'suggestion.title', left: '"A"', right: '"B"' }
    ]);
    expect(diffOutputs({ a: 1 }, { a: 1 })).toEqual([]);
  });
});
