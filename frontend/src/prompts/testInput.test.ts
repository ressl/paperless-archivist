import { describe, expect, it } from 'vitest';
import { promptSample } from './testInput';

describe('prompt test sample', () => {
  it('uses trimmed pasted text before considering the document selection', () => {
    expect(promptSample(' \r\n\t ', '', 'ocr')).toEqual({ kind: 'empty' });
    expect(promptSample('  invoice  ', '17', 'ocr')).toEqual({ kind: 'text', text: 'invoice', truncatedAt: null });
    expect(promptSample('\n', ' 0017 ', 'ocr')).toEqual({ kind: 'document', id: 17 });
    expect(promptSample('', '2147483647', 'ocr')).toEqual({ kind: 'document', id: 2_147_483_647 });
    for (const invalid of ['2147483648', '-1', '0', '+3', '1.5', '1e2', '0xff']) {
      expect(promptSample('', invalid, 'ocr')).toEqual({ kind: 'invalid' });
    }
  });

  it('applies the same Unicode character budget as the service, even for supplementary characters', () => {
    const text = '🧾'.repeat(20_000);
    expect(promptSample(text + 'x', '', 'metadata')).toEqual({ kind: 'text', text, truncatedAt: 16_000 });
    for (const [stage, limit] of [['ocr', 12_000], ['metadata', 16_000]] as const) {
      const sample = '🧾'.repeat(limit);
      expect(promptSample(sample, '', stage)).toMatchObject({ truncatedAt: null });
      expect(promptSample(sample + 'x', '', stage)).toMatchObject({ truncatedAt: limit });
    }
    const mixed = 'a'.repeat(19_999) + '🧾';
    expect(promptSample(mixed + 'x', '', 'ocr')).toEqual({ kind: 'text', text: mixed, truncatedAt: 12_000 });
  });
});
