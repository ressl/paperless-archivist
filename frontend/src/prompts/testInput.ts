import type { RuntimeSettings, Stage } from '../api/client';
import { defaultModelForProvider, enabledProviderIndex, normalizedProviderName } from '../modelCatalog';

// The service prepares up to 20,000 Unicode scalars for language detection
// and catalogue ranking. The model sees only the stage-specific excerpt.
export function promptSample(text: string, id: string, stage: Stage) {
  const trimmed = text.trim();
  if (trimmed) {
    const chars = [...trimmed.slice(0, 40_000)];
    const limit = stage === 'ocr' ? 12_000 : 16_000;
    return { kind: 'text' as const, text: chars.slice(0, 20_000).join(''), truncatedAt: chars.length > limit ? limit : null };
  }
  const raw = id.trim();
  if (raw === '') return { kind: 'empty' as const };
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > 2_147_483_647) return { kind: 'invalid' as const };
  return { kind: 'document' as const, id: value };
}

// The OCR tester sends sample text to a text provider. Only a metadata
// test without an explicit provider inherits a stage-specific model.
export function promptTargets({ ai, workflow }: RuntimeSettings) {
  const enabled = enabledProviderIndex(ai.providers);
  const providers = ai.providers
    .filter((p) => p.kind !== 'mineru' && enabled.get(normalizedProviderName(p.name)) === p)
    .map((p) => ({ name: p.name, model: defaultModelForProvider(ai, p, 'text') }));
  const override = ai.stage_models.find((entry) => entry.stage === 'metadata');
  const find = (name: string) => providers.find((p) => normalizedProviderName(p.name) === normalizedProviderName(name));
  const text = find(ai.default_provider);
  const meta = override ? find(override.provider) : text;
  return {
    providers,
    metadataEnabled: workflow.enabled_stages.includes('metadata'),
    text,
    metadata: meta && { name: meta.name, model: override?.model.trim() || meta.model }
  };
}
