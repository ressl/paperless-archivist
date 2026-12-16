import { expect, it } from 'vitest';
import { catalogModelOptions, parseCost, validateCatalog, validateFieldMappings } from './helpers';

it('accepts decimal commas and points without confusing a cleared price with a malformed amount', () => {
  expect(parseCost('0,05')).toBe(0.05);
  expect(parseCost(' ,5 ')).toBe(0.5);
  expect(parseCost('1.25e-7')).toBe(1.25e-7);
  expect(parseCost(' ')).toBeNull();
  expect(parseCost('0.0')).toBe(0);
  for (const raw of ['1e', 'e5', '1,2.3', '10,20,0', '0x11', '-1.2', '.', '1e309', '1e-400', 'NaN']) {
    expect(parseCost(raw)).toBeUndefined();
  }
  expect(parseCost('0', true)).toBeUndefined();
  expect(parseCost('1000000000', true)).toBe(1_000_000_000);
  expect(parseCost('1000000000,10', true)).toBeUndefined();
  expect(parseCost('', true)).toBeNull();
});

it('retains pipes and whitespace inside instructions', () => {
  const result = validateFieldMappings([], 'Price | enabled | Total; Amount | EUR|CHF | USD', (key) => key);
  expect(result.additions).toEqual([{
    field_name: 'Price', enabled: true, aliases: ['Total', 'Amount'], instructions: 'EUR|CHF | USD'
  }]);
});

it('keeps invalid multi-line imports out of the saved settings, including repeated field names', () => {
  const mappings = [{ field_name: 'Käufer', enabled: false, aliases: [], instructions: null }];
  for (const invalid of ['KÄUFER | enabled', 'Preis | disable', ' | disabled', 'Name', 'preis | disabled']) {
    const result = validateFieldMappings(mappings, 'Preis | enabled\n' + invalid, (key) => key);
    expect(result.importError).toBeTruthy();
    expect(result.additions).toEqual([]);
  }
  const result = validateFieldMappings(mappings, 'Nettobetrag | DISABLED', (key) => key);
  expect(result.importError).toBeUndefined();
  expect(result.additions).toEqual([{ field_name: 'Nettobetrag', enabled: false, aliases: [], instructions: null }]);
});

it('shows a custom current model before discovery completes', () => {
  const options = catalogModelOptions(
    { name: 'remote', kind: 'openai', base_url: 'https://example.test' },
    'text', 'custom',
    [{ provider_kind: 'openai', capability: 'text', model_id: 'catalog', recommended: true }],
    null, (key) => key
  );
  expect(options.map((option) => option.value)).toEqual(['custom', 'catalog']);
});

it('keeps distinct picker values while editing incomplete, padded and duplicate catalog rows', () => {
  const text = { provider_kind: 'openai', capability: 'text', model_id: ' ID ', recommended: true } as const;
  const entries = [
    text,
    { ...text, capability: 'vision' as const },
    { ...text, provider_kind: 'openai_compatible' as const },
    { ...text, model_id: 'ID' },
    { ...text, model_id: '   ' },
    { ...text, model_id: 'id' }
  ];
  const errors = validateCatalog(entries, (key, values) => key + (values?.row ?? ''));
  expect([...errors]).toEqual([[3, 'settings.catalog.duplicate1'], [4, 'settings.catalog.required']]);
  const options = catalogModelOptions(
    { name: 'remote', kind: 'openai', base_url: 'https://example.test' },
    'text', '', entries,
    [{ name: 'ID' }, { name: ' live ' }, { name: 'live' }, { name: '' }], (key) => key
  );
  expect(options.map((option) => option.value)).toEqual(['ID', 'id', 'live']);
  expect(options[0].label).toBe('ID · ★');
});
