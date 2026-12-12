import { expect, it } from 'vitest';
import { catalogModelOptions, parseFieldMappings, serializeFieldMappings } from './helpers';

it('retains pipes and whitespace inside instructions', () => {
  const mappings = [{ field_name: 'Price', enabled: true, aliases: [], instructions: 'EUR|CHF | USD' }];
  expect(parseFieldMappings(serializeFieldMappings(mappings))).toEqual(mappings);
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
