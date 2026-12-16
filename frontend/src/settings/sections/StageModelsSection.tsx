import { useId } from 'react';
import { ScanText, Tags } from 'lucide-react';
import type { RuntimeSettings, Stage } from '../../api/client';
import { useI18n } from '../../i18n/I18nProvider';
import { stageLabel } from '../../lib/format';
import { FormField, Section } from '../../lib/ui';
import { defaultModelForProvider, enabledProviderIndex, normalizedProviderName, runtimeProvider } from '../../modelCatalog';
import { catalogModelOptions, installedOllamaModelOptions, isOllamaCloudProvider } from './helpers';
import type { OllamaModelLoadState } from './types';

type Ai = RuntimeSettings['ai'];
type StageModelsProps = {
  ai: Ai;
  enabledStages: RuntimeSettings['workflow']['enabled_stages'];
  models: Record<number, OllamaModelLoadState>;
  onChange: (overrides: Ai['stage_models']) => void;
};

export function StageModelsSection(props: StageModelsProps) {
  const { t } = useI18n();
  return (
    <Section title={t('settings.stage_models.title')} className="stage-models">
      <p className="field-hint">{t('settings.stage_models.description')}</p>
      <div className="stage-models-grid">
        <StageModel {...props} stage="ocr" />
        <StageModel {...props} stage="metadata" />
      </div>
    </Section>
  );
}

function StageModel({ stage, ai, enabledStages, models, onChange }: StageModelsProps & { stage: Stage }) {
  const { t } = useI18n();
  const providerId = useId();
  const modelId = useId();
  const listId = useId();
  const label = stageLabel(stage, t);
  const Icon = stage === 'ocr' ? ScanText : Tags;
  const capability = stage === 'ocr' ? 'vision' : 'text';
  const override = ai.stage_models.find((entry) => entry.stage === stage);
  const name = normalizedProviderName(override?.provider ?? ai.default_provider);
  const enabled = enabledProviderIndex(ai.providers);
  const provider = enabled.get(name);
  const inactive = enabledStages && !enabledStages.includes(stage);
  const fixed = provider?.kind === 'mineru';
  const unsupported = fixed && stage === 'metadata';
  const unavailable = !provider || unsupported;
  const choices = ai.providers.filter((entry) =>
    (stage === 'ocr' || entry.kind !== 'mineru') &&
    enabled.get(normalizedProviderName(entry.name)) === entry
  );
  const defaultModel = provider ? defaultModelForProvider(ai, provider, capability) : '';
  const currentModel = fixed ? 'mineru' : override?.model.trim() || defaultModel;
  const canEdit = override && provider && !fixed;
  const state = provider && models[ai.providers.indexOf(provider)];
  const live = state?.loaded && !state.error ? state.models : null;
  const options = canEdit
    ? provider.kind === 'ollama' && !isOllamaCloudProvider(runtimeProvider(ai, provider))
      ? installedOllamaModelOptions(live ?? [], '', true, '', t)
      : catalogModelOptions(provider, capability, '', ai.model_catalog, live, t)
    : [];

  // Replace in place, keeping unrelated entries (including legacy stages) intact.
  // Editing a duplicate assignment also repairs it.
  function assign(providerName: string, model: string) {
    const first = ai.stage_models.findIndex((entry) => entry.stage === stage);
    const next = ai.stage_models.filter((entry) => entry.stage !== stage);
    if (providerName) {
      next.splice(first < 0 ? next.length : first, 0, { stage, provider: providerName, model });
    }
    onChange(next);
  }

  return (
    <div className="stage-model">
      <div className="stage-model-title">
        <Icon size={17} aria-hidden="true" />
        <strong>{label}</strong>
        {inactive ? (
          <span>{t('settings.stage_models.inactive')}</span>
        ) : override && (
          <span className="is-custom">{t('settings.stage_models.custom')}</span>
        )}
      </div>
      <FormField
        htmlFor={providerId}
        label={t('settings.stage_models.provider', { stage: label })}
        error={
          unsupported && (override || !inactive)
            ? t('settings.stage_models.vision_only')
            : !provider ? t('settings.stage_models.unavailable') : undefined
        }
      >
        <select
          id={providerId}
          value={override ? provider?.name ?? override.provider : ''}
          onChange={(event) => {
            const selected = choices.find((entry) => entry.name === event.target.value);
            assign(selected?.name ?? '', selected?.kind === 'mineru' ? 'mineru' : '');
          }}
        >
          <option value="">{t('settings.stage_models.inherit', { provider: ai.default_provider })}</option>
          {override && unavailable && (
            <option value={provider?.name ?? override.provider} disabled>{override.provider}</option>
          )}
          {choices.map((entry, index) => <option key={index} value={entry.name}>{entry.name}</option>)}
        </select>
      </FormField>
      {fixed && !unsupported && <p className="field-hint">{t('settings.stage_models.fixed_ocr')}</p>}
      {canEdit && (
        <FormField
          htmlFor={modelId}
          label={t('settings.stage_models.model', { stage: label })}
          help={t('settings.stage_models.hint')}
        >
          <input
            id={modelId}
            list={listId}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={defaultModel}
            value={override.model}
            onChange={(event) => assign(provider.name, event.target.value)}
          />
          <datalist id={listId}>
            {options.filter((entry) => entry.value).map((entry) => (
              <option key={entry.value} value={entry.value}>{entry.label}</option>
            ))}
          </datalist>
        </FormField>
      )}
      {!unavailable && (
        <div className="stage-model-summary">
          <span>{t('settings.stage_models.effective')}</span>
          <code>{currentModel}</code>
        </div>
      )}
    </div>
  );
}
