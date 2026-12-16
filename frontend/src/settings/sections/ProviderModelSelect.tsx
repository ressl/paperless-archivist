import { InfoTooltip } from '../../lib/ui';
import { RefreshCw } from 'lucide-react';
import type { ModelCatalogEntry } from '../../api/client';
import { useI18n } from '../../i18n/I18nProvider';
import hardwareRecommendations from '../../hardwareRecommendations.json';
import type { ModelCapability, ModelProviderDescriptor, OllamaModelLoadState } from './types';
import {
  catalogModelOptions,
  installedOllamaModelOptions,
  isOllamaCloudProvider,
  ollamaSelectPlaceholder
} from './helpers';

type HardwareRecommendationProfile = {
  id: string;
  label: string;
  title: string;
  items: Array<{
    label: string;
    model: string;
  }>;
};

type HardwareRecommendationData = {
  profiles: HardwareRecommendationProfile[];
};

const recommendationProfile = (hardwareRecommendations as HardwareRecommendationData).profiles[0];

export function ProviderModelSelect({
  capability,
  label,
  allowEmpty = false,
  provider,
  value,
  catalog,
  ollamaState,
  onChange,
  onRefresh
}: {
  capability: ModelCapability;
  label?: string;
  allowEmpty?: boolean;
  provider: ModelProviderDescriptor;
  value: string;
  catalog: ModelCatalogEntry[];
  ollamaState?: OllamaModelLoadState;
  onChange: (value: string) => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  // Local Ollama discovers *installed* models (/api/tags); every other provider
  // (Ollama Cloud, OpenAI, Anthropic, OpenAI-compatible) discovers its *catalog*
  // via /v1/models. Both flow through the same sync button + status.
  const usesInstalledModels = provider.kind === 'ollama' && !isOllamaCloudProvider(provider);
  const hasReliableList = Boolean(ollamaState?.loaded && !ollamaState.error);
  const syncedModels = hasReliableList ? ollamaState?.models ?? [] : null;
  const options = usesInstalledModels
    ? installedOllamaModelOptions(
        ollamaState?.models ?? [],
        value,
        hasReliableList,
        ollamaSelectPlaceholder(ollamaState, t),
        t
      )
    : catalogModelOptions(provider, capability, value, catalog ?? [], syncedModels, t);
  const liveNames = syncedModels?.map((model) => model.name) ?? [];
  const currentIsMissing = Boolean(value) && hasReliableList && !liveNames.some((name) => name === value);
  const refreshLabel = t(usesInstalledModels ? 'settings.ollama.reload_models' : 'settings.models.refresh');
  const modelLabel = label ?? t(capability === 'vision' ? 'settings.models.named_vision' : 'settings.models.named_text', {
    provider: provider.name
  });

  return (
    <div className="model-select-block">
      <div className="model-select-row">
        <select
          value={value}
          title={options.find((option) => option.value === value)?.label ?? value}
          aria-label={modelLabel}
          onChange={(event) => onChange(event.target.value)}
        >
          {allowEmpty && <option value="">{t('generic.none')}</option>}
          {!allowEmpty && !value && (
            <option value="">{options.find((option) => !option.value)?.label ?? t('settings.stage_models.default')}</option>
          )}
          {options.filter((option) => option.value).map((option) => (
            <option key={option.value || option.label} value={option.value} disabled={!option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {usesInstalledModels && <HardwareRecommendationInfo />}
        <button
          className="icon-button"
          title={ollamaState?.requiresSave ? t('settings.models.save_first') : refreshLabel}
          aria-label={refreshLabel}
          type="button"
          disabled={ollamaState?.loading || ollamaState?.requiresSave}
          onClick={onRefresh}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      <ModelListStatus state={ollamaState} local={usesInstalledModels} currentIsMissing={currentIsMissing} />
    </div>
  );
}

function ModelListStatus({
  state,
  local,
  currentIsMissing
}: {
  state?: OllamaModelLoadState;
  local: boolean;
  currentIsMissing: boolean;
}) {
  const { t } = useI18n();
  if (state?.loading) {
    return <p className="field-hint">{t(local ? 'settings.ollama.loading' : 'settings.models.loading')}</p>;
  }
  if (state?.error) {
    return <p className="field-hint error">{state.error}</p>;
  }
  if (state?.loaded && state.models.length === 0) {
    return <p className="field-hint warning">{t(local ? 'settings.ollama.no_models' : 'settings.models.none')}</p>;
  }
  if (currentIsMissing) {
    return <p className="field-hint warning">{t(local ? 'settings.ollama.model_missing' : 'settings.models.missing')}</p>;
  }
  return null;
}

function HardwareRecommendationInfo() {
  const { t } = useI18n();
  if (!recommendationProfile) return null;

  return (
    <InfoTooltip label={t('settings.hardware_recommendation', { label: recommendationProfile.label })}>
      <strong>{recommendationProfile.title}</strong>
      {recommendationProfile.items.map((item) => (
        <span key={item.label}>
          <b>{item.label}:</b> <code>{item.model}</code>
        </span>
      ))}
    </InfoTooltip>
  );
}
