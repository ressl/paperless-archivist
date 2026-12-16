import { useId } from 'react';
import { Trash2 } from 'lucide-react';
import { AiProviderKind, ModelCatalogEntry, ProviderTuning, RuntimeSettings } from '../../api/client';
import { recommendedModel } from '../../modelCatalog';
import { useI18n } from '../../i18n/I18nProvider';
import { Button, FormField } from '../../lib/ui';
import { ProviderModelSelect } from './ProviderModelSelect';
import { TuningDisclosure, type TuningField } from './tuning';
import type { OllamaModelLoadState } from './types';

type Provider = RuntimeSettings['ai']['providers'][number];
export type RateKey = 'cost_per_1m_input_tokens_usd' | 'cost_per_1m_output_tokens_usd';
export type RateDrafts = Partial<Record<RateKey, string>>;
export type ProviderFieldErrors = { name?: string; baseUrl?: string; inputCost?: string; outputCost?: string };

// Every backend provider kind, in menu order; labels come from i18n. (#434)
const PROVIDER_KINDS: readonly AiProviderKind[] = ['ollama', 'openai', 'anthropic', 'openai_compatible', 'mineru'];

export function ProviderCard({
  provider,
  catalog,
  globals,
  ollamaState,
  savedConnectionName,
  secret,
  onSecretChange,
  onChangeProvider,
  rates,
  onRateChange,
  onChangeTuning,
  onResetTuningBlock,
  onRefreshModels,
  errors = {},
  builtIn,
  removalError,
  onRemove
}: {
  provider: Provider;
  catalog: ModelCatalogEntry[];
  globals: RuntimeSettings;
  ollamaState?: OllamaModelLoadState;
  savedConnectionName?: string;
  secret: string;
  onSecretChange: (value: string) => void;
  onChangeProvider: (patch: Partial<Provider>) => void;
  rates?: RateDrafts;
  onRateChange: (key: RateKey, value: string) => void;
  onChangeTuning: (patch: Partial<ProviderTuning>) => void;
  onResetTuningBlock: (fields: readonly TuningField[]) => void;
  onRefreshModels: () => void;
  errors?: ProviderFieldErrors;
  builtIn: boolean;
  removalError?: string;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const ids = {
    name: useId(),
    kind: useId(),
    baseUrl: useId(),
    inputCost: useId(),
    outputCost: useId(),
    apiKey: useId()
  };
  const nameErrorId = `${ids.name}-error`;
  const baseUrlErrorId = `${ids.baseUrl}-error`;
  return (
    <fieldset className="card">
      <legend>{provider.name.trim() || t('settings.provider.provider')}</legend>
      <FormField label={t('settings.provider.name')} htmlFor={ids.name} error={errors.name} errorId={nameErrorId}>
        <input
          id={ids.name}
          value={provider.name}
          disabled={builtIn}
          aria-label={t('settings.provider.name')}
          aria-invalid={Boolean(errors.name)}
          aria-describedby={errors.name ? nameErrorId : undefined}
          onChange={(event) => onChangeProvider({ name: event.target.value })}
        />
      </FormField>
      <FormField label={t('settings.provider.kind')} htmlFor={ids.kind}>
        <select
          id={ids.kind}
          value={provider.kind}
          disabled={builtIn}
          onChange={(event) => {
            const kind = event.target.value as AiProviderKind;
            const nextProvider = { ...provider, kind };
            onChangeProvider({
              kind,
              default_text_model: recommendedModel(nextProvider, 'text'),
              default_vision_model: recommendedModel(nextProvider, 'vision')
            });
          }}
        >
          {PROVIDER_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {t(`settings.provider.kind.${kind}`)}
            </option>
          ))}
        </select>
      </FormField>
      <FormField
        label={t('settings.provider.base_url')}
        htmlFor={ids.baseUrl}
        help={provider.kind === 'mineru'
          ? t('settings.provider.mineru_base_url_hint')
          : provider.enabled && ollamaState?.requiresSave ? t('settings.models.save_first') : undefined}
        error={errors.baseUrl}
        errorId={baseUrlErrorId}
      >
        <input
          id={ids.baseUrl}
          value={provider.base_url}
          aria-label={t('settings.provider.base_url')}
          aria-invalid={Boolean(errors.baseUrl)}
          aria-describedby={errors.baseUrl ? baseUrlErrorId : undefined}
          onChange={(event) => onChangeProvider({ base_url: event.target.value })}
        />
      </FormField>
      <FormField label={t('settings.provider.input_cost')} htmlFor={ids.inputCost} error={errors.inputCost}>
        <input
          id={ids.inputCost}
          type="text"
          inputMode="decimal"
          value={rates?.cost_per_1m_input_tokens_usd ?? provider.cost_per_1m_input_tokens_usd ?? ''}
          onChange={(event) => onRateChange('cost_per_1m_input_tokens_usd', event.target.value)}
        />
      </FormField>
      <FormField label={t('settings.provider.output_cost')} htmlFor={ids.outputCost} error={errors.outputCost}>
        <input
          id={ids.outputCost}
          type="text"
          inputMode="decimal"
          value={rates?.cost_per_1m_output_tokens_usd ?? provider.cost_per_1m_output_tokens_usd ?? ''}
          onChange={(event) => onRateChange('cost_per_1m_output_tokens_usd', event.target.value)}
        />
      </FormField>
      {provider.kind !== 'mineru' && (
        <div className="settings-field">
          {t('settings.provider.text_model')}
          <ProviderModelSelect
            capability="text"
            provider={provider}
            value={provider.default_text_model ?? ''}
            catalog={catalog}
            ollamaState={ollamaState}
            onChange={(value) => onChangeProvider({ default_text_model: value })}
            onRefresh={onRefreshModels}
          />
        </div>
      )}
      <div className="settings-field">
        {t('settings.provider.vision_model')}
        {provider.kind === 'mineru' ? (
          <input
            value="mineru"
            disabled
            aria-label={t('settings.provider.vision_model')}
          />
        ) : (
          <ProviderModelSelect
            capability="vision"
            provider={provider}
            value={provider.default_vision_model ?? ''}
            catalog={catalog}
            ollamaState={ollamaState}
            onChange={(value) => onChangeProvider({ default_vision_model: value })}
            onRefresh={onRefreshModels}
          />
        )}
      </div>
      <FormField label={t('settings.provider.api_key')} htmlFor={ids.apiKey}>
        <input
          id={ids.apiKey}
          type="password"
          value={secret}
          placeholder={provider.secret_id ? t('settings.paperless.configured') : ''}
          onChange={(event) => onSecretChange(event.target.value)}
        />
      </FormField>
      <label className="inline">
        <input
          type="checkbox"
          checked={provider.enabled}
          onChange={(event) => onChangeProvider({ enabled: event.target.checked })}
        />
        {t('settings.provider.enabled')}
      </label>
      {builtIn ? (
        <p className="field-hint">{t('settings.provider.builtin_disable_only')}</p>
      ) : (
        <Button
          type="button"
          variant="secondary"
          icon={<Trash2 size={16} aria-hidden="true" />}
          onClick={onRemove}
        >
          {t('settings.provider.remove')}
        </Button>
      )}
      {removalError && (
        <p className="field-hint error" role="alert">
          {removalError}
        </p>
      )}
      <TuningDisclosure
        provider={provider}
        globals={globals}
        savedConnectionName={savedConnectionName}
        onChangeTuning={onChangeTuning}
        onResetBlock={onResetTuningBlock}
      />
    </fieldset>
  );
}
