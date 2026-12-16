import type { TFunction } from '../../i18n/I18nProvider';
import type {
  ModelCatalogEntry,
  ModelUsageTier,
  OllamaInstalledModel,
  RuntimeSettings
} from '../../api/client';
import { isOllamaCloudProvider, modelOptionLabel, modelOptions } from '../../modelCatalog';
import type { ModelCapability, ModelProviderDescriptor } from './types';

// ---------------------------------------------------------------------------
// Pure helpers shared by the Settings sections. No React here so they can be
// imported by any section without pulling in JSX.
// ---------------------------------------------------------------------------

export function sanitizeConnectionDetail(detail: string) {
  return detail
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/Token\s+[A-Za-z0-9._~+/=-]+/gi, 'Token [redacted]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/gi, 'sk-[redacted]')
    .replace(/api[_-]?key["'\s:=]+[A-Za-z0-9._~+/=-]+/gi, 'api_key=[redacted]');
}

// Keep incomplete drafts distinct from clearing a price. Browser number
// inputs can drop the comma in "0,05" or expose an incomplete "1e" as "".
export function parseCost(value: string, budget = false): number | null | undefined {
  const raw = value.trim().replace(',', '.');
  if (!raw) return null;
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return undefined;
  if (parsed === 0 && /[1-9]/.test(raw.split(/e/i)[0])) return undefined;
  if (budget && (parsed === 0 || parsed > 1_000_000_000)) return undefined;
  return parsed;
}


export function splitTags(value: string) {
  return value
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

type Mappings = RuntimeSettings['fields']['mappings'];

// Only pasted, new mappings use the legacy line format. Existing values stay
// structured so pipes, semicolons and newlines survive a round trip.
export function validateFieldMappings(mappings: Mappings, raw: string, t: TFunction) {
  const names = new Set<string>();
  const errors = mappings.map(({ field_name }) => {
    const name = field_name.toLowerCase();
    if (!name.trim()) return t('settings.mappings.required');
    if (names.has(name)) return t('settings.mappings.duplicate', { name: field_name });
    names.add(name);
    return undefined;
  });
  const additions: Mappings = [];
  let importError: string | undefined;
  for (const [index, row] of raw.split('\n').entries()) {
    if (!row.trim()) continue;
    const [field, state, aliases = '', ...rest] = row.split('|');
    const name = field.trim();
    const flag = state?.trim().toLowerCase();
    if (!name || (flag !== 'enabled' && flag !== 'disabled')) {
      importError = t('settings.mappings.invalid_line', { line: index + 1 });
      break;
    }
    if (names.has(name.toLowerCase())) {
      importError = t('settings.mappings.duplicate', { name });
      break;
    }
    names.add(name.toLowerCase());
    additions.push({
      field_name: name,
      enabled: flag === 'enabled',
      aliases: aliases.split(';').map((alias) => alias.trim()).filter(Boolean),
      instructions: rest.join('|').trim() || null
    });
  }
  return { errors, importError, additions: importError ? [] : additions };
}
export function formatModelSize(sizeBytes: number | null | undefined, t?: TFunction) {
  if (!sizeBytes || sizeBytes <= 0) return t ? t('settings.ollama.unknown_size') : 'unknown size';
  return `${(sizeBytes / 1024 ** 3).toFixed(sizeBytes >= 10 * 1024 ** 3 ? 1 : 2)} GB`;
}

export function usageTierLabel(tier: ModelUsageTier, t: TFunction): string {
  return tier === 'extra_high' ? t('settings.catalog.extra_high') : t(`settings.tuning.reasoning.${tier}`);
}

export function validateCatalog(entries: ModelCatalogEntry[], t: TFunction) {
  const first = new Map<string, number>();
  const errors = new Map<number, string>();
  entries.forEach(({ provider_kind, capability, model_id }, index) => {
    const id = model_id.trim();
    if (!id) {
      errors.set(index, t('settings.catalog.required'));
      return;
    }
    const key = `${provider_kind}:${capability}:${id}`;
    const row = first.get(key);
    if (row == null) first.set(key, index + 1);
    else errors.set(index, t('settings.catalog.duplicate', { row }));
  });
  return errors;
}

function catalogEntryLabel(entry: ModelCatalogEntry, t: TFunction): string {
  const parts = [entry.label || entry.model_id.trim()];
  if (entry.recommended) parts.push('★');
  if (entry.usage_tier) parts.push(usageTierLabel(entry.usage_tier, t));
  if (entry.context) parts.push(entry.context);
  return parts.join(' · ');
}

/// Builds the dropdown options for catalog-driven providers (everything except
/// local Ollama), merging the curated catalog with a live `/v1/models` sync:
/// catalog entries keep their recommendation label; entries absent from the
/// live list are flagged; live IDs not in the catalog are appended.
export function catalogModelOptions(
  provider: ModelProviderDescriptor,
  capability: ModelCapability,
  value: string,
  catalogEntries: ModelCatalogEntry[],
  syncedModels: OllamaInstalledModel[] | null,
  t: TFunction
): { value: string; label: string }[] {
  // The editable settings catalog is the source of truth. Fall back to the
  // static modelCatalog.ts only when the settings catalog has no entry for
  // this provider kind + capability (so the dropdown is never empty).
  const entries = new Map<string, ModelCatalogEntry>();
  for (const entry of catalogEntries) {
    if (entry.provider_kind !== provider.kind || entry.capability !== capability) continue;
    const id = entry.model_id.trim();
    if (id && !entries.has(id)) entries.set(id, entry);
  }
  const base =
    entries.size > 0
      ? Array.from(entries, ([value, entry]) => ({ value, label: catalogEntryLabel(entry, t) }))
      : modelOptions(provider, capability, value).map((option) => ({
          value: option.value,
          label: modelOptionLabel(option)
        }));
  if (!syncedModels) {
    if (value && !base.some((option) => option.value === value)) {
      return [{ value, label: value }, ...base];
    }
    return base;
  }
  const liveNames = new Set(syncedModels.map((model) => model.name.trim()).filter(Boolean));
  const baseValues = new Set(base.map((option) => option.value));
  const merged = base.map((option) => ({
    value: option.value,
    label: liveNames.has(option.value)
      ? option.label
      : `${option.label} · ⚠ ${t('settings.ollama.not_listed')}`
  }));
  for (const name of liveNames) {
    if (!baseValues.has(name)) {
      merged.push({ value: name, label: name });
    }
  }
  if (value && !baseValues.has(value) && !liveNames.has(value)) {
    merged.unshift({ value, label: value });
  }
  return merged;
}

export function installedOllamaModelLabel(model: OllamaInstalledModel, t: TFunction) {
  return [
    model.name,
    model.parameter_size || t('settings.ollama.unknown_parameters'),
    model.quantization_level || t('settings.ollama.unknown_quantization'),
    formatModelSize(model.size_bytes, t)
  ].join(' · ');
}

export function installedOllamaModelOptions(
  models: OllamaInstalledModel[],
  current: string,
  loaded: boolean,
  placeholder: string,
  t: TFunction
) {
  const options = models.map((model) => ({
    value: model.name,
    label: installedOllamaModelLabel(model, t)
  }));
  const hasCurrent = models.some((model) => model.name === current);
  if (current && !loaded && !hasCurrent) {
    return [{ value: current, label: current }, ...options];
  }
  if (current && loaded && !hasCurrent) {
    return [{ value: current, label: `⚠ ${current} · ${t('settings.ollama.not_installed')}` }, ...options];
  }
  if (!current && loaded && options.length === 0) {
    return [{ value: '', label: t('settings.ollama.none_installed') }];
  }
  if (!current && !loaded) {
    return [{ value: '', label: placeholder }];
  }
  return options;
}

export function ollamaSelectPlaceholder(
  state: { error: string | null; loading: boolean } | undefined,
  t: TFunction
) {
  if (state?.error) return t('settings.ollama.unavailable');
  if (state?.loading) return t('settings.ollama.loading_select');
  return t('settings.ollama.load_select');
}

export { isOllamaCloudProvider };
