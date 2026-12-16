import { describe, expect, it } from 'vitest';
import { changeBlocks, diffLines, lineDiffStats } from './lineDiff';

const lines = (...values: string[]) => values.join('\n');

describe('lineDiff (#435)', () => {
  it('keeps context around separated edits and counts omitted lines once', () => {
    const a = lines('1', '2', '3', '4', 'old', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15');
    const b = a.replace('old', 'new\nnext').replace('11\n', '');
    expect(changeBlocks(diffLines(a, b))).toEqual([
      { kind: 'gap', count: 2 },
      { kind: 'equal', text: '3\n4' },
      { kind: 'removed', text: 'old' },
      { kind: 'added', text: 'new\nnext' },
      { kind: 'equal', text: '5\n6' },
      { kind: 'gap', count: 2 },
      { kind: 'equal', text: '9\n10' },
      { kind: 'removed', text: '11' },
      { kind: 'equal', text: '12\n13' },
      { kind: 'gap', count: 2 }
    ]);
    expect(changeBlocks(diffLines(a, a))).toEqual([]);
  });

  it('skips entire unchanged paragraphs before or after the edit', () => {
    const prose = 'abc '.repeat(100);
    expect(changeBlocks(diffLines(lines(prose, 'a', prose), lines(prose, 'b', prose)))).toEqual([
      { kind: 'gap', count: 1 },
      { kind: 'removed', text: 'a' },
      { kind: 'added', text: 'b' },
      { kind: 'gap', count: 1 }
    ]);
  });

  it('reports identical text as unchanged', () => {
    expect(lineDiffStats(lines('a', 'b'), lines('a', 'b'))).toEqual({ changedLines: 0, addedLines: 0, removedLines: 0 });
  });

  it('counts one inserted line as one addition, not as changes to every following line', () => {
    const before = lines('a', 'b', 'c', 'd', 'e');
    const after = lines('a', 'NEW', 'b', 'c', 'd', 'e');
    expect(lineDiffStats(before, after)).toEqual({ changedLines: 0, addedLines: 1, removedLines: 0 });
    expect(diffLines(before, after).map((op) => op.kind)).toEqual(['equal', 'added', 'equal', 'equal', 'equal', 'equal']);
  });

  it('counts one deleted line as one removal', () => {
    expect(lineDiffStats(lines('a', 'b', 'c', 'd'), lines('b', 'c', 'd'))).toEqual({
      changedLines: 0,
      addedLines: 0,
      removedLines: 1
    });
  });

  it('pairs an in-place edit as a changed line', () => {
    expect(lineDiffStats(lines('a', 'b', 'c'), lines('a', 'B', 'c'))).toEqual({
      changedLines: 1,
      addedLines: 0,
      removedLines: 0
    });
  });

  it('handles mixed hunks and CRLF input', () => {
    const before = 'keep\r\nold one\r\nold two\r\nmiddle\r\ngone\r\nend';
    const after = lines('keep', 'new one', 'middle', 'end', 'extra');
    expect(lineDiffStats(before, after)).toEqual({ changedLines: 1, addedLines: 1, removedLines: 2 });
  });

  it('reconstructs both sides from the operations', () => {
    const before = lines('x', 'a', 'b', 'c', 'y');
    const after = lines('a', 'c', 'b', 'z', 'y');
    const ops = diffLines(before, after);
    expect(ops.filter((op) => op.kind !== 'added').map((op) => op.line)).toEqual(before.split('\n'));
    expect(ops.filter((op) => op.kind !== 'removed').map((op) => op.line)).toEqual(after.split('\n'));
  });
});
