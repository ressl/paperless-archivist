import { expect, it } from 'vitest';
import { formatMttc } from './format';

it('carries rounding over minute and hour boundaries', () => {
  expect(formatMttc(59.6)).toBe('1m');
  expect(formatMttc(119.6)).toBe('2m');
  expect(formatMttc(3599.6)).toBe('1h');
  expect(formatMttc(7199)).toBe('2h');
});
