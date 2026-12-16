import { describe, expect, it } from 'vitest';
import type { RuntimeSettings } from './api/client';
import {
  MINIMAX_M3_MODEL,
  SGLANG_MINIMAX_M3_PROVIDER_NAME,
  defaultModelForProvider,
  isOllamaCloudProvider,
  modelOptions,
  recommendedModel,
  withModelDefaults
} from './modelCatalog';

function oldSettings(): RuntimeSettings {
  return {
    ai: {
      default_provider: 'ollama',
      default_text_model: 'qwen3:8b',
      default_vision_model: 'qwen2.5vl:7b',
      providers: [],
      model_catalog: []
    },
    paperless: {},
    security: {},
    notifications: {},
    workflow: {},
    fields: {}
  } as unknown as RuntimeSettings;
}

describe('worker model selection', () => {
  it('uses the configured Ollama endpoint for discovery even if the label suggests another type', () => {
    expect(isOllamaCloudProvider({
      kind: 'ollama', name: 'private-cloud', base_url: 'http://ollama:11434'
    })).toBe(false);
    expect(isOllamaCloudProvider({
      kind: 'ollama', name: 'remote', base_url: 'https://OLLAMA.com/'
    })).toBe(true);
  });

  it('prioritises global defaults only for the selected provider, then uses the same fallback as the worker', () => {
    const { ai } = oldSettings();
    const other = { name: 'other', default_text_model: ' custom ', default_vision_model: null };
    const selected = { ...other, name: ' OLLAMA ' };
    ai.default_text_model = ' global ';
    ai.default_vision_model = ' vision ';
    expect(defaultModelForProvider(ai, other, 'text')).toBe('custom');
    expect(defaultModelForProvider(ai, selected, 'text')).toBe('global');
    expect(defaultModelForProvider(ai, other, 'vision')).toBe('vision');
    ai.default_text_model = ' ';
    ai.default_vision_model = '';
    expect(defaultModelForProvider(ai, selected, 'text')).toBe('custom');
    expect(defaultModelForProvider(ai, { ...other, default_text_model: ' ' }, 'text')).toBe('qwen3:8b');
    expect(defaultModelForProvider(ai, selected, 'vision')).toBe('qwen2.5vl:7b');
  });
});

describe('SGLang MiniMax M3 model defaults', () => {
  it('adds the exact M3 model without replacing the generic Qwen recommendation', () => {
    const provider = {
      name: SGLANG_MINIMAX_M3_PROVIDER_NAME,
      kind: 'openai_compatible' as const,
      base_url: ''
    };
    const options = modelOptions(provider, 'text');

    expect(options.map((option) => option.value)).toContain(MINIMAX_M3_MODEL);
    expect(recommendedModel(provider, 'text')).toBe('qwen3:8b');
    expect(modelOptions(provider, 'vision').map((option) => option.value)).toContain(
      MINIMAX_M3_MODEL
    );
  });

  it('upgrades old settings once with a disabled multimodal preset and catalog entries', () => {
    const upgraded = withModelDefaults(withModelDefaults(oldSettings()));
    const presets = upgraded.ai.providers.filter(
      (provider) => provider.name === SGLANG_MINIMAX_M3_PROVIDER_NAME
    );
    const catalogEntries = upgraded.ai.model_catalog.filter(
      (entry) =>
        entry.provider_kind === 'openai_compatible' && entry.model_id === MINIMAX_M3_MODEL
    );

    expect(presets).toHaveLength(1);
    expect(presets[0]).toMatchObject({
      kind: 'openai_compatible',
      base_url: '',
      default_text_model: MINIMAX_M3_MODEL,
      default_vision_model: MINIMAX_M3_MODEL,
      secret_id: null,
      enabled: false,
      tuning: {
        worker_concurrency: 1,
        reasoning_effort: null,
        max_output_tokens: 4096,
        structured_output: 'auto',
        request_timeout_seconds: 180
      }
    });
    expect(catalogEntries).toHaveLength(2);
    expect(catalogEntries.map((entry) => entry.capability).sort()).toEqual(['text', 'vision']);
    expect(catalogEntries.every((entry) => !entry.recommended)).toBe(true);
  });

  it('preserves a case-renamed operator preset and custom catalog metadata', () => {
    const settings = oldSettings();
    settings.ai.providers.push({
      name: ' SGLANG-MINIMAX-M3 ',
      kind: 'openai_compatible',
      base_url: 'https://operator.example.test/v1',
      default_text_model: null,
      default_vision_model: null,
      cost_per_1m_input_tokens_usd: null,
      cost_per_1m_output_tokens_usd: null,
      secret_id: null,
      enabled: false,
      tuning: {} as RuntimeSettings['ai']['providers'][number]['tuning']
    });
    settings.ai.model_catalog.push({
      provider_kind: 'openai_compatible',
      capability: 'text',
      model_id: MINIMAX_M3_MODEL,
      label: 'Operator label',
      recommended: false,
      context: 'custom context',
      modality: 'text',
    });

    const upgraded = withModelDefaults(settings);
    const matchingProviders = upgraded.ai.providers.filter(
      (provider) => provider.name.trim().toLowerCase() === SGLANG_MINIMAX_M3_PROVIDER_NAME
    );
    const matchingCatalog = upgraded.ai.model_catalog.filter(
      (entry) => entry.model_id === MINIMAX_M3_MODEL
    );

    expect(matchingProviders).toHaveLength(1);
    expect(matchingProviders[0].base_url).toBe('https://operator.example.test/v1');
    expect(matchingProviders[0].default_text_model).toBeNull();
    expect(matchingCatalog).toHaveLength(2);
    const textEntry = matchingCatalog.find((entry) => entry.capability === 'text');
    const visionEntry = matchingCatalog.find((entry) => entry.capability === 'vision');
    expect(textEntry?.label).toBe('Operator label');
    expect(textEntry?.context).toBe('custom context');
    expect(visionEntry).toMatchObject({
      provider_kind: 'openai_compatible',
      model_id: MINIMAX_M3_MODEL,
      recommended: false,
      modality: 'text+image'
    });
  });
});
