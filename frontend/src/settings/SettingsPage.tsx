import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Cpu, Files, LayoutGrid, Plus, Save, Settings2, Workflow } from 'lucide-react';
import {
  api,
  AiProviderKind,
  ModelCatalogEntry,
  ProviderTuning,
  RuntimeSettings
} from '../api/client';
import {
  defaultModelForProvider,
  defaultProvider,
  enabledProviderIndex,
  normalizedProviderName,
  providerDefaults,
  recommendedModel,
  runtimeProvider,
  withModelDefaults
} from '../modelCatalog';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { ErrorState, LoadingState } from '../lib/states';
import { useResource } from '../lib/useResource';
import { ActionButton, PageHeader, errorToString, localizedErrorMessage, run } from '../lib/ui';
import { LanguageSelector } from '../lib/LanguageSelector';
import { useConfirm } from '../lib/ConfirmDialog';
import { WorkflowConfirmation } from '../lib/WorkflowConfirmation';
import { workflowStages } from '../lib/workflow';
import { useUnsavedChangesGuard } from '../lib/unsavedChanges';
import { FieldDrafts, useFieldDrafts } from '../lib/fieldDrafts';
import { activePaperless } from './paperless';
import { AiDefaultsSection } from './sections/AiDefaultsSection';
import { CompletionTagsSection } from './sections/CompletionTagsSection';
import { FieldsSection, useFieldMappingEditor } from './sections/FieldsSection';
import { FirstRunWizard, firstRunWizardSteps } from './sections/FirstRunWizard';
import { MetadataSection } from './sections/MetadataSection';
import { ModelCatalogEditor, type CatalogHandle } from './sections/ModelCatalogEditor';
import { NotificationsSection } from './sections/NotificationsSection';
import { OcrSection } from './sections/OcrSection';
import { PaperlessSection } from './sections/PaperlessSection';
import { ProviderCard, type ProviderFieldErrors, type RateDrafts, type RateKey } from './sections/ProviderCard';
import { SecuritySection } from './sections/SecuritySection';
import { StageModelsSection } from './sections/StageModelsSection';
import { TaggingSection } from './sections/TaggingSection';
import { UiSection } from './sections/UiSection';
import { WorkflowProcessingSection, useWorkflowLimits } from './sections/WorkflowProcessingSection';
import {
  TUNING_PRESETS,
  tuningPresetKindFor,
  type TuningField
} from './sections/tuning';
import {
  paperlessBaseUrlProblem,
  paperlessBaseUrlProblemFeedback,
  paperlessSettingsChanged,
  paperlessTestFailure,
  paperlessTestSuccess,
  paperlessUnsavedSettingsFeedback,
  providerTestFailure,
  providerTestSuccess
} from './sections/connectionTests';
import { parseCost, sanitizeConnectionDetail, validateCatalog } from './sections/helpers';
import type { ConnectionTestState } from './sections/types';
import { useProviderModels } from './useProviderModels';

// #229: the typed-but-unsaved provider API keys are tracked by list index so a
// rename keeps the entry. The save endpoint still matches secrets by provider
// name, so translate back to a name-keyed map at the boundary.
function providerSecretsByName(
  settings: RuntimeSettings,
  secretsByIndex: Record<number, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  settings.ai.providers.forEach((provider, index) => {
    const secret = secretsByIndex[index];
    if (secret && provider.name) out[provider.name] = secret;
  });
  return out;
}

export function shiftIndexedProviderState<T>(current: Record<number, T>, removedIndex: number) {
  const shifted: Record<number, T> = {};
  Object.entries(current).forEach(([rawIndex, value]) => {
    const index = Number(rawIndex);
    if (index < removedIndex) shifted[index] = value;
    if (index > removedIndex) shifted[index - 1] = value;
  });
  return shifted;
}

type ProviderConfigurationValidation = {
  providerErrors: ProviderFieldErrors[];
  defaultProvider?: string;
  ollamaBaseUrl?: string;
  referenceErrors: string[];
  hasErrors: boolean;
};

function validHttpBaseUrl(value: string) {
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function validateProviderConfiguration(
  settings: RuntimeSettings,
  t: TFunction,
  rates: Record<number, RateDrafts> = {}
): ProviderConfigurationValidation {
  const providers = settings.ai.providers;
  const providerErrors: ProviderFieldErrors[] = providers.map(() => ({}));
  const nameGroups = new Map<string, number[]>();
  providers.forEach((provider, index) => {
    const invalidPrice = (key: RateKey) => parseCost(rates[index]?.[key] ?? String(provider[key] ?? '')) === undefined;
    if (invalidPrice('cost_per_1m_input_tokens_usd')) {
      providerErrors[index].inputCost = t('settings.provider.price_error');
    }
    if (invalidPrice('cost_per_1m_output_tokens_usd')) {
      providerErrors[index].outputCost = t('settings.provider.price_error');
    }
    const name = provider.name.trim();
    if (!name) {
      providerErrors[index].name = t('settings.provider.validation.name_required');
      return;
    }
    const normalized = name.toLowerCase();
    nameGroups.set(normalized, [...(nameGroups.get(normalized) ?? []), index]);
  });

  for (const indexes of nameGroups.values()) {
    if (indexes.length < 2) continue;
    indexes.forEach((index, position) => {
      const other = indexes[(position + 1) % indexes.length];
      providerErrors[index].name = t('settings.provider.validation.name_duplicate', {
        name: providers[other].name.trim()
      });
    });
  }

  let ollamaBaseUrl: string | undefined;
  providers.forEach((provider, index) => {
    if (!provider.enabled) return;
    const name = provider.name.trim() || t('settings.provider.provider');
    const legacyOllama = provider.name.trim().toLowerCase() === 'ollama';
    const baseUrl = legacyOllama ? settings.ai.ollama_base_url : provider.base_url;
    const error = !baseUrl.trim()
      ? t('settings.provider.validation.base_url_required', { provider: name })
      : !validHttpBaseUrl(baseUrl)
        ? t('settings.provider.validation.base_url_invalid', { provider: name })
        : undefined;
    if (legacyOllama) ollamaBaseUrl = error;
    else providerErrors[index].baseUrl = error;
  });

  const enabled = enabledProviderIndex(providers);
  const defaultProvider =
    enabled.get(normalizedProviderName(settings.ai.default_provider))
      ? undefined
      : t('settings.provider.validation.default_invalid', {
          provider: settings.ai.default_provider.trim() || t('settings.provider.provider')
        });

  const referenceErrors: string[] = [];
  const stages = new Set<string>();
  for (const override of settings.ai.stage_models) {
    if (stages.has(override.stage)) {
      referenceErrors.push(
        t('settings.provider.validation.duplicate_stage', { stage: override.stage })
      );
    }
    stages.add(override.stage);
    const match = enabled.get(normalizedProviderName(override.provider));
    if (!match) {
      referenceErrors.push(
        t('settings.provider.validation.stage_invalid', {
          stage: override.stage,
          provider: override.provider.trim() || t('settings.provider.provider')
        })
      );
    } else if (override.stage === 'metadata' && match.kind === 'mineru') {
      referenceErrors.push(t('settings.stage_models.vision_only'));
    }
  }

  if (!stages.has('metadata') && (settings.workflow.enabled_stages?.includes('metadata') ?? true)
    && enabled.get(normalizedProviderName(settings.ai.default_provider))?.kind === 'mineru') {
    referenceErrors.push(t('settings.stage_models.vision_only'));
  }

  const hasErrors =
    providerErrors.some((error) => Object.values(error).some(Boolean)) ||
    Boolean(defaultProvider || ollamaBaseUrl) ||
    referenceErrors.length > 0;
  return { providerErrors, defaultProvider, ollamaBaseUrl, referenceErrors, hasErrors };
}

const settingsGroups = [
  { key: 'all', label: 'dashboard.range.all', icon: LayoutGrid },
  { key: 'processing', label: 'settings.category.processing', icon: Workflow },
  { key: 'documents', label: 'dashboard.metric.documents', icon: Files },
  { key: 'models', label: 'settings.category.models', icon: Cpu },
  { key: 'system', label: 'nav.group.system', icon: Settings2 }
] as const;

type SettingsGroup = typeof settingsGroups[number]['key'];

function SettingsSaveButton({ busy, disabled, drafts, onSave }: {
  busy: boolean;
  disabled: boolean;
  drafts: ReturnType<typeof useFieldDrafts>;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const [requested, setRequested] = useState(false);
  // A keyboard or assistive click can arrive without the input blurring.
  // Let React render the committed values before validation and submission.
  useEffect(() => {
    if (!requested || drafts.pending) return;
    setRequested(false);
    if (!busy && !disabled) onSave();
  }, [requested, drafts.pending, busy, disabled, onSave]);
  return (
    <ActionButton
      icon={<Save />}
      label={t('generic.save')}
      busy={busy || requested}
      disabled={disabled}
      onClick={() => {
        if (!drafts.pending) return onSave();
        setRequested(true);
        drafts.flush();
      }}
    />
  );
}

// Feedback belongs to the draft that was tested. Edits invalidate both an
// existing result and the eventual response to an in-flight check.
function useConnectionTest(draft: object | undefined, transient: string | Record<number, string>) {
  const [state, setState] = useState<ConnectionTestState | null>(null);
  const generation = useRef(0);
  // Invalidate the old check before the new draft can receive a click.
  // A passive reset can clear a check already started for the new draft.
  useLayoutEffect(() => {
    setState(null);
    return () => { generation.current++; };
  }, [draft, transient]);
  const begin = () => {
    const id = ++generation.current;
    return (result: ConnectionTestState) => {
      if (generation.current === id) setState(result);
    };
  };
  return [state, begin] as const;
}

export function SettingsPage({ setError }: { setError: (error: string | null) => void }) {
  const { t } = useI18n();
  const [group, setGroup] = useState<SettingsGroup>('all');
  // Keep all controls mounted so that switching groups preserves drafts,
  // open disclosures and validation on the whole configuration.
  const show = (key: SettingsGroup) => group === 'all' || group === key;
  const [settings, setSettings] = useState<RuntimeSettings | null>(null);
  const [savedSettings, setSavedSettings] = useState<RuntimeSettings | null>(null);
  const [token, setToken] = useState('');
  // #229: key transient per-provider state (typed API key + loaded models) by
  // the provider's stable list index rather than its mutable display name, so
  // renaming a provider no longer drops the in-progress secret or model list.
  const [providerSecrets, setProviderSecrets] = useState<Record<number, string>>({});
  const [rates, setRates] = useState<Record<number, RateDrafts>>({});
  const [budgetDraft, setBudgetDraft] = useState<string>();
  const providerModels = useProviderModels(settings, providerSecrets);
  const [providerRemovalErrors, setProviderRemovalErrors] = useState<Record<number, string>>({});
  const [notificationWebhook, setNotificationWebhook] = useState('');
  const [paperlessTest, beginPaperlessTest] = useConnectionTest(settings?.paperless, token);
  const [providerTest, beginProviderTest] = useConnectionTest(settings?.ai, providerSecrets);
  const [notificationTest, beginNotificationTest] = useConnectionTest(settings?.notifications, notificationWebhook);
  const [busy, setBusy] = useState(false);
  const [confirmWorkflow, setConfirmWorkflow] = useState(false);
  const limits = useWorkflowLimits();
  const fieldMappings = useFieldMappingEditor(settings?.fields.mappings);
  const drafts = useFieldDrafts();
  const [result, setResult] = useState<string | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();

  // #423: the form is dirty when the draft differs from the last saved/loaded
  // settings or any write-only secret field holds typed input. Registered with
  // the navigation guard so a tab switch or reload asks before dropping it.
  const settingsChanged = useMemo(
    () => Boolean(settings && savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings)),
    [settings, savedSettings]
  );
  const budget = budgetDraft ?? String(settings?.ui?.monthly_cost_budget_usd ?? '');
  const invalidBudget = parseCost(budget, true) === undefined;
  const dirty =
    drafts.pending ||
    (budgetDraft !== undefined && invalidBudget) ||
    Object.values(rates).some((row) => Object.values(row).some((raw) => parseCost(raw) === undefined)) ||
    Boolean(limits.firstError) ||
    settingsChanged ||
    token.trim() !== '' ||
    notificationWebhook.trim() !== '' ||
    Object.values(providerSecrets).some((secret) => secret.trim() !== '');
  useUnsavedChangesGuard(dirty);

  const initial = useResource((signal) => api.settings({ signal }), [], {
    onSuccess: (data) => {
      const nextSettings = withModelDefaults(data);
      providerModels.saved(data, nextSettings);
      setSettings(nextSettings);
      setSavedSettings(nextSettings);
    }
  });

  // Stable React keys for the provider cards. The name is edited in place,
  // so a name-based key remounted the card (and dropped focus) on every
  // keystroke. Keys grow with the list and shift on removal like the other
  // index-addressed provider state. #416
  const providerKeyState = useRef({ next: 0, keys: [] as string[] });
  const pendingNames = useRef(new Map<string, string>());
  const modelSection = useRef<HTMLDivElement>(null);
  const catalogEditor = useRef<CatalogHandle>(null);
  const catalogErrors = useMemo(
    () => validateCatalog(settings?.ai.model_catalog ?? [], t),
    [settings?.ai.model_catalog, t]
  );

  if (!settings) {
    return (
      <section className="page">
        <PageHeader title={t('settings.loading_title')} />
        {initial.error != null ? (
          <ErrorState title={localizedErrorMessage(initial.error, t)} onRetry={() => void initial.reload()} />
        ) : <LoadingState />}
      </section>
    );
  }

  const update = (updater: (settings: RuntimeSettings) => RuntimeSettings) => {
    // Any further edit invalidates the "Saved" confirmation so it can't linger
    // over a now-dirty form. (#296)
    setResult(null);
    setProviderRemovalErrors({});
    setSettings((current) => (current ? updater(current) : current));
  };

  // Per-slice patch helpers keep the section components purely presentational:
  // each receives its own slice + a typed onChange that merges a partial patch.
  const updatePaperless = (patch: Partial<RuntimeSettings['paperless']>) =>
    update((s) => ({ ...s, paperless: { ...s.paperless, ...patch } }));
  const updateAi = (patch: Partial<RuntimeSettings['ai']>) =>
    update((s) => {
      const ai = { ...s.ai, ...patch };
      if (patch.ollama_base_url !== undefined) {
        ai.providers = ai.providers.map((entry) => runtimeProvider(ai, entry));
      }
      return { ...s, ai };
    });
  const updateWorkflow = (patch: Partial<RuntimeSettings['workflow']>) =>
    update((s) => ({ ...s, workflow: { ...s.workflow, ...patch } }));
  const updateWorkflowTags = (patch: Record<string, string>) =>
    update((s) => ({ ...s, workflow: { ...s.workflow, tags: { ...s.workflow.tags, ...patch } } }));
  const updateOcr = (patch: Partial<RuntimeSettings['ocr']>) =>
    update((s) => ({ ...s, ocr: { ...s.ocr, ...patch } }));
  const updateTagging = (patch: Partial<RuntimeSettings['tagging']>) =>
    update((s) => ({ ...s, tagging: { ...s.tagging, ...patch } }));
  const updateFields = (patch: Partial<RuntimeSettings['fields']>) =>
    update((s) => ({ ...s, fields: { ...s.fields, ...patch } }));
  const updateMetadata = (patch: Partial<RuntimeSettings['metadata']>) =>
    update((s) => ({ ...s, metadata: { ...s.metadata, ...patch } }));
  const updateNotifications = (patch: Partial<RuntimeSettings['notifications']>) =>
    update((s) => ({ ...s, notifications: { ...s.notifications, ...patch } }));
  const updateSecurity = (patch: Partial<RuntimeSettings['security']>) =>
    update((s) => ({ ...s, security: { ...s.security, ...patch } }));
  const updateUi = (patch: Partial<NonNullable<RuntimeSettings['ui']>>) =>
    update((s) => ({ ...s, ui: { ...(s.ui ?? {}), ...patch } }));

  const updateCatalog = (next: ModelCatalogEntry[]) =>
    update((s) => ({ ...s, ai: { ...s.ai, model_catalog: next } }));
  const providerKeys = syncProviderKeys(providerKeyState.current, settings.ai.providers.length);
  const updateProvider = (index: number, patch: Partial<RuntimeSettings['ai']['providers'][number]>) => {
    // A name can be empty or temporarily match a sibling while it is being
    // edited. Keep references on the last unambiguous name until it is valid.
    const key = providerKeys[index];
    const previous = pendingNames.current.get(key) ?? settings.ai.providers[index].name;
    const matches = (name: string) => normalizedProviderName(name) === normalizedProviderName(previous);
    const next = patch.name;
    const normalized = normalizedProviderName(next ?? '');
    const rename = next !== undefined && normalized !== '' && !settings.ai.providers.some(
      (provider, other) => other !== index && normalizedProviderName(provider.name) === normalized
    );
    if (rename) pendingNames.current.delete(key);
    else if (next !== undefined) pendingNames.current.set(key, previous);
    update((s) => {
      const providers = [...s.ai.providers];
      const current = providers[index];
      providers[index] = { ...current, ...patch };
      const activeDefaultProvider = matches(s.ai.default_provider);
      return {
        ...s,
        ai: {
          ...s.ai,
          default_provider: rename && activeDefaultProvider ? next : s.ai.default_provider,
          ollama_base_url: normalizedProviderName(previous) === 'ollama' && patch.base_url !== undefined
            ? patch.base_url
            : s.ai.ollama_base_url,
          stage_models: rename
            ? s.ai.stage_models.map((entry) => matches(entry.provider) ? { ...entry, provider: next } : entry)
            : s.ai.stage_models,
          default_text_model:
            activeDefaultProvider && typeof patch.default_text_model === 'string'
              ? patch.default_text_model
              : s.ai.default_text_model,
          default_vision_model:
            activeDefaultProvider && typeof patch.default_vision_model === 'string'
              ? patch.default_vision_model
              : s.ai.default_vision_model,
          providers
        }
      };
    });
  };
  const updateProviderTuning = (index: number, patch: Partial<ProviderTuning>) =>
    update((s) => {
      const providers = [...s.ai.providers];
      const current = providers[index];
      const tuning: ProviderTuning = { ...(current.tuning ?? {}), ...patch };
      providers[index] = { ...current, tuning };
      return { ...s, ai: { ...s.ai, providers } };
    });
  const resetProviderTuningBlock = (index: number, fields: readonly TuningField[]) =>
    update((s) => {
      const providers = [...s.ai.providers];
      const current = providers[index];
      const presetKind = tuningPresetKindFor(current);
      const preset = TUNING_PRESETS[presetKind];
      const tuning: ProviderTuning = { ...(current.tuning ?? {}) };
      for (const field of fields) {
        // Type-safe write: each field is a key on ProviderTuning and the
        // preset map carries the same field. Cast through Record to satisfy
        // TS's per-field union; the satisfies in tuning.tsx keeps names honest.
        (tuning as Record<string, unknown>)[field] = (preset as Record<string, unknown>)[field] ?? null;
      }
      providers[index] = { ...current, tuning };
      return { ...s, ai: { ...s.ai, providers } };
    });
  const selectDefaultProvider = (name: string) =>
    update((s) => {
      const provider = s.ai.providers.find((entry) => entry.name === name);
      const selectedProvider =
        provider ?? { name: 'ollama', kind: 'ollama' as AiProviderKind, base_url: s.ai.ollama_base_url };
      return {
        ...s,
        ai: {
          ...s.ai,
          default_provider: name,
          default_text_model: provider?.default_text_model || recommendedModel(selectedProvider, 'text'),
          default_vision_model: provider?.default_vision_model || recommendedModel(selectedProvider, 'vision')
        }
      };
    });
  const openAiCompatibleDefaults = providerDefaults('openai_compatible');
  const addProvider = () => {
    update((s) => ({
      ...s,
      ai: {
        ...s.ai,
        providers: [
          ...s.ai.providers,
          {
            name: `provider-${s.ai.providers.length + 1}`,
            kind: 'openai_compatible',
            base_url: '',
            default_text_model: openAiCompatibleDefaults.default_text_model,
            default_vision_model: openAiCompatibleDefaults.default_vision_model,
            cost_per_1m_input_tokens_usd: null,
            cost_per_1m_output_tokens_usd: null,
            secret_id: null,
            enabled: true,
            tuning: { ...TUNING_PRESETS.openai_compatible }
          }
        ]
      }
    }));
  };

  const removeProvider = async (index: number) => {
    const provider = settings.ai.providers[index];
    if (!provider || providerModels.builtIn(index)) return;
    const references: string[] = [];
    if (settings.ai.default_provider.trim().toLowerCase() === provider.name.trim().toLowerCase()) {
      references.push(t('settings.provider.reference_default'));
    }
    settings.ai.stage_models
      .filter(
        (override) =>
          override.provider.trim().toLowerCase() === provider.name.trim().toLowerCase()
      )
      .forEach((override) =>
        references.push(t('settings.provider.reference_stage', { stage: override.stage }))
      );
    if (references.length > 0) {
      setProviderRemovalErrors((current) => ({
        ...current,
        [index]: t('settings.provider.remove_blocked', {
          provider: provider.name.trim(),
          references: references.join(', ')
        })
      }));
      return;
    }
    const confirmed = await confirm({
      title: t('settings.provider.remove_dialog_title', { provider: provider.name.trim() }),
      description: t('settings.provider.remove_confirm', { provider: provider.name.trim() }),
      confirmLabel: t('settings.provider.remove')
    });
    if (!confirmed) return;

    providerModels.remove(index);
    pendingNames.current.delete(providerKeys[index]);
    providerKeyState.current.keys.splice(index, 1);
    setProviderSecrets((current) => shiftIndexedProviderState(current, index));
    setRates((current) => shiftIndexedProviderState(current, index));
    setProviderRemovalErrors((current) => shiftIndexedProviderState(current, index));
    update((current) => ({
      ...current,
      ai: {
        ...current.ai,
        providers: current.ai.providers.filter((_, providerIndex) => providerIndex !== index)
      }
    }));
  };

  const selectedDefaultProvider = defaultProvider(settings);
  const selectedDefaultProviderIndex = settings.ai.providers.findIndex(
    (provider) => normalizedProviderName(provider.name) === normalizedProviderName(settings.ai.default_provider)
  );
  const selectedProviderDraft =
    selectedDefaultProviderIndex >= 0 ? settings.ai.providers[selectedDefaultProviderIndex] : null;
  const selectedProviderModel =
    selectedProviderDraft?.kind === 'mineru'
      ? 'mineru'
      : selectedProviderDraft ? defaultModelForProvider(settings.ai, selectedProviderDraft, 'text') : '';
  const selectedProviderSecret =
    selectedDefaultProviderIndex >= 0 ? providerSecrets[selectedDefaultProviderIndex] : undefined;
  const providerValidation = validateProviderConfiguration(settings, t, rates);
  const catalogError = catalogErrors.keys().next().value;
  const modelErrors = providerValidation.hasErrors || catalogError != null;
  const saveBlocked = modelErrors || Boolean(limits.firstError) || fieldMappings.invalid || invalidBudget;
  const invalidGroup = limits.firstError ? 'processing' : fieldMappings.invalid ? 'documents' : modelErrors ? 'models' : 'system';
  const checkCatalog = invalidGroup === 'models' && !providerValidation.hasErrors && catalogError != null;
  const focusFirstError = () => {
    if (group !== 'all') setGroup(invalidGroup);
    if (invalidGroup === 'documents') return fieldMappings.focusError();
    if (checkCatalog) return catalogEditor.current?.reveal(catalogError);
    requestAnimationFrame(() => {
      const field = invalidGroup === 'system' ? document.getElementById('ui-cost-budget') : limits.firstError
        ? limits.firstErrorRef.current
        : modelSection.current?.querySelector<HTMLElement>('[aria-invalid=true]:not(:disabled)') ??
          modelSection.current?.querySelector<HTMLElement>('.settings-validation-summary');
      field?.focus();
      (field?.closest('.form-field') ?? field)?.scrollIntoView?.({ block: 'center' });
    });
  };

  const runPaperlessTest = () => {
    const setPaperlessTest = beginPaperlessTest();
    if (savedSettings && paperlessSettingsChanged(settings, savedSettings, token)) {
      setPaperlessTest(paperlessUnsavedSettingsFeedback(settings, savedSettings, token, t));
      return;
    }
    const baseUrlProblem = paperlessBaseUrlProblem(activePaperless(settings.paperless).base_url);
    if (baseUrlProblem) {
      setPaperlessTest(paperlessBaseUrlProblemFeedback(baseUrlProblem, t));
      return;
    }
    setPaperlessTest({
      status: 'running',
      title: t('settings.paperless.test_running.title'),
      description: t('settings.paperless.test_running.description'),
      hints: [t('settings.paperless.test_running.hint')]
    });
    api
      .testPaperless()
      .then((data) => {
        setPaperlessTest(data.ok ? paperlessTestSuccess(t) : paperlessTestFailure(data.error, t));
      })
      .catch((err) => {
        setPaperlessTest(paperlessTestFailure(errorToString(err), t));
      });
  };
  const runProviderTest = () => {
    if (!selectedProviderDraft || providerValidation.defaultProvider) return;
    const setProviderTest = beginProviderTest();
    setProviderTest({
      status: 'running',
      title: t('settings.provider.test_running.title'),
      description: t('settings.provider.test_running.description', {
        provider: selectedDefaultProvider.name,
        model: selectedProviderModel
      }),
      hints: [t('settings.provider.test_running.hint')]
    });
    api
      .testProvider({
        name: selectedDefaultProvider.name,
        kind: selectedDefaultProvider.kind,
        base_url: selectedDefaultProvider.base_url,
        model: selectedProviderModel,
        tuning: selectedProviderDraft?.tuning ?? {},
        secret_id: selectedProviderDraft?.secret_id ?? null,
        secret: selectedProviderSecret?.trim() ? selectedProviderSecret : null
      })
      .then((data) => {
        const testedProvider = { ...selectedDefaultProvider, name: data.provider };
        setProviderTest(
          data.ok
            ? providerTestSuccess(testedProvider, data.model, t)
            : providerTestFailure(testedProvider, data.model, data.error, t)
        );
      })
      .catch((err) => {
        setProviderTest(
          providerTestFailure(selectedDefaultProvider, selectedProviderModel, errorToString(err), t)
        );
      });
  };
  const runNotificationTest = () => {
    const setNotificationTest = beginNotificationTest();
    setNotificationTest({
      status: 'running',
      title: t('settings.notifications.test_running.title'),
      description: t('settings.notifications.test_running.description'),
      hints: [t('settings.notifications.test_running.hint')]
    });
    api
      .testNotification()
      .then((data) => {
        setNotificationTest(
          data.ok
            ? {
                status: 'success',
                title: t('settings.notifications.success.title'),
                description: t('settings.notifications.success.description'),
                hints: [t('settings.notifications.success.hint')]
              }
            : {
                status: 'error',
                title: t('settings.notifications.failure.title'),
                description: t('settings.notifications.failure.description'),
                hints: [
                  t('settings.notifications.failure.hint_url'),
                  t('settings.notifications.failure.hint_reachable'),
                  t('settings.notifications.failure.hint_saved')
                ],
                details: sanitizeConnectionDetail(data.error ?? t('generic.request_failed'))
              }
        );
      })
      .catch((err) => {
        setNotificationTest({
          status: 'error',
          title: t('settings.notifications.failure.title'),
          description: t('settings.notifications.failure.description'),
          hints: [
            t('settings.notifications.failure.hint_url'),
            t('settings.notifications.failure.hint_reachable'),
            t('settings.notifications.failure.hint_saved')
          ],
          details: sanitizeConnectionDetail(errorToString(err))
        });
      });
  };

  const firstRunSteps = firstRunWizardSteps(settings, savedSettings, selectedDefaultProvider, t);
  const changedArchive = Boolean(savedSettings &&
    activePaperless(settings.paperless).base_url !== activePaperless(savedSettings.paperless).base_url);
  const requestSave = () => {
    if (saveBlocked) return;
    const previous = savedSettings?.workflow;
    const next = settings.workflow;
    const stepsChanged = workflowStages(previous?.enabled_stages).join() !== workflowStages(next.enabled_stages).join();
    if (next.mode === 'full_auto' && (
      previous?.mode !== 'full_auto' ||
      (!next.dry_run && (previous.dry_run || (previous.paused && !next.paused) || changedArchive || stepsChanged))
    )) {
      setConfirmWorkflow(true);
      return;
    }
    return saveSettings();
  };

  const saveSettings = () => {
    if (saveBlocked) return;
    return run(
      setBusy,
      setError,
      () =>
        api
          .saveSettings(settings, token, providerSecretsByName(settings, providerSecrets), notificationWebhook)
          .then((saved) => {
            const nextSettings = withModelDefaults(saved);
            providerModels.saved(saved, nextSettings);
            setSettings(nextSettings);
            setSavedSettings(nextSettings);
            fieldMappings.setActive(null);
            fieldMappings.setRaw('');
            setToken('');
            setProviderSecrets({});
            setRates({});
            setBudgetDraft(undefined);
            setNotificationWebhook('');
            setResult(t('generic.saved'));
          }),
      t
    );
  };

  const page = (
    <section className="page settings-page">
      <PageHeader title={t('settings.title')}>
        <LanguageSelector compact />
      </PageHeader>
      <FirstRunWizard steps={firstRunSteps} />
      <div className="settings-groups" role="group" aria-label={t('settings.title')}>
        {settingsGroups.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            type="button"
            aria-pressed={group === key}
            onClick={() => setGroup(key)}
          >
            <Icon size={16} aria-hidden="true" />
            {t(label)}
            {key === 'models' && modelErrors && <span className="form-error">!</span>}
            {key === 'system' && invalidBudget && <span className="form-error">!</span>}
          </button>
        ))}
      </div>
      <fieldset className="settings-body" disabled={busy}>
        <div className="settings-grid processing-settings" hidden={!show('processing')}>
          <div className="settings-column">
            <PaperlessSection
              value={settings.paperless}
              onChange={updatePaperless}
              token={token}
              onTokenChange={(value) => {
                setResult(null);
                setToken(value);
              }}
              test={paperlessTest}
              onTest={runPaperlessTest}
            />
            <CompletionTagsSection value={settings.workflow.tags} onChange={updateWorkflowTags} />
          </div>
          <div className="settings-column">
            <WorkflowProcessingSection
              value={settings.workflow}
              provider={selectedProviderDraft ?? settings.ai.providers.find((provider) => provider.enabled)}
              limits={limits}
              onChange={updateWorkflow}
            />
            <OcrSection value={settings.ocr} onChange={updateOcr} />
          </div>
        </div>
        <div className="settings-grid" hidden={!show('documents')}>
          <TaggingSection value={settings.tagging} onChange={updateTagging} />
          <FieldsSection value={settings.fields} editor={fieldMappings} onChange={updateFields} />
          <MetadataSection value={settings.metadata} onChange={updateMetadata} />
        </div>
        <div className="settings-column" ref={modelSection} hidden={!show('models')}>
          {providerValidation.hasErrors && (
            <div className="settings-validation-summary" role="alert" tabIndex={-1}>
              <span>{t('settings.provider.validation.save_blocked')}</span>
              {providerValidation.referenceErrors.length > 0 && (
                <ul>
                  {providerValidation.referenceErrors.map((error, index) => (
                    <li key={`${error}-${index}`}>{error}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <AiDefaultsSection
            ai={settings.ai}
            onChange={updateAi}
            selectedProvider={selectedDefaultProvider}
            ollamaState={providerModels.visible[selectedDefaultProviderIndex]}
            onSelectDefaultProvider={selectDefaultProvider}
            onRefreshModels={() => providerModels.refresh(selectedDefaultProviderIndex)}
            test={providerTest}
            onTest={runProviderTest}
            errors={{
              defaultProvider: providerValidation.defaultProvider,
              ollamaBaseUrl: providerValidation.ollamaBaseUrl
            }}
          />
          <StageModelsSection
            ai={settings.ai}
            enabledStages={settings.workflow.enabled_stages}
            models={providerModels.visible}
            onChange={(stage_models) => updateAi({ stage_models })}
          />
          <header className="page-header">
            <h3>{t('settings.providers')}</h3>
            <button type="button" title={t('settings.provider.add')} onClick={addProvider}>
              <Plus size={16} /> {t('settings.provider.add')}
            </button>
          </header>
          <div className="provider-list">
            {settings.ai.providers.map((provider, index) => (
              <ProviderCard
                key={providerKeys[index]}
                provider={runtimeProvider(settings.ai, provider)}
                catalog={settings.ai.model_catalog}
                globals={settings}
                ollamaState={providerModels.visible[index]}
                savedConnectionName={providerModels.savedConnectionName(index)}
                secret={providerSecrets[index] ?? ''}
                onSecretChange={(value) => {
                  setResult(null);
                  setProviderSecrets((current) => ({ ...current, [index]: value }));
                }}
                onChangeProvider={(patch) => updateProvider(index, patch)}
                rates={rates[index]}
                onRateChange={(key, raw) => {
                  setRates((current) => ({ ...current, [index]: { ...current[index], [key]: raw } }));
                  const price = parseCost(raw);
                  if (price !== undefined) updateProvider(index, { [key]: price });
                }}
                onChangeTuning={(patch) => updateProviderTuning(index, patch)}
                onResetTuningBlock={(fields) => resetProviderTuningBlock(index, fields)}
                onRefreshModels={() => providerModels.refresh(index)}
                errors={providerValidation.providerErrors[index]}
                builtIn={providerModels.builtIn(index)}
                removalError={providerRemovalErrors[index]}
                onRemove={() => void removeProvider(index)}
              />
            ))}
          </div>
          <ModelCatalogEditor ref={catalogEditor} catalog={settings.ai.model_catalog} errors={catalogErrors} onChange={updateCatalog} />
        </div>
        <div className="settings-grid" hidden={!show('system')}>
          <NotificationsSection
            value={settings.notifications}
            onChange={updateNotifications}
            webhook={notificationWebhook}
            onWebhookChange={(value) => {
              setResult(null);
              setNotificationWebhook(value);
            }}
            test={notificationTest}
            onTest={runNotificationTest}
          />
          <SecuritySection value={settings.security} onChange={updateSecurity} />
          <UiSection
            value={settings.ui}
            onChange={updateUi}
            budget={budget}
            budgetError={invalidBudget ? t('settings.ui.budget_error') : undefined}
            onBudgetChange={(raw) => {
              setBudgetDraft(raw);
              const price = parseCost(raw, true);
              if (price !== undefined) updateUi({ monthly_cost_budget_usd: price });
            }}
          />
        </div>
      </fieldset>
      {/* #423: sticky save bar so Save is always reachable on this long page,
          with a dirty indicator announced politely when it changes. */}
      <div className="toolbar settings-save-bar" role="region" aria-label={t('settings.save_bar')}>
        <span className="settings-save-state" role="status" aria-live="polite">
          {dirty ? (
            <span className="dirty-pill">{t('settings.unsaved_changes')}</span>
          ) : saveBlocked ? (
            <span className="form-error">{t('settings.needs_correction')}</span>
          ) : result ? (
            <span className="result">{result}</span>
          ) : (
            <span className="field-hint">{t('settings.all_saved')}</span>
          )}
        </span>
        {saveBlocked && (
          <button type="button" className="check-settings" onClick={focusFirstError}>
            {t(invalidGroup === 'processing' ? 'settings.workflow.check_limits'
              : invalidGroup === 'documents' ? 'settings.mappings.check'
              : invalidGroup === 'system' ? 'settings.ui.budget_check'
              : checkCatalog ? 'settings.catalog.check' : 'settings.provider.check')}
          </button>
        )}
        <SettingsSaveButton busy={busy} disabled={saveBlocked} drafts={drafts} onSave={requestSave} />
      </div>
      {confirmDialog}
      {confirmWorkflow && (
        <WorkflowConfirmation
          action="save"
          current={settings.workflow}
          revision={savedSettings?.revision}
          changedArchive={changedArchive}
          onConfirm={() => { setConfirmWorkflow(false); void saveSettings(); }}
          onCancel={() => setConfirmWorkflow(false)}
        />
      )}
    </section>
  );
  return <FieldDrafts value={drafts.register}>{page}</FieldDrafts>;
}

function syncProviderKeys(state: { next: number; keys: string[] }, count: number): string[] {
  while (state.keys.length < count) {
    state.keys.push(`provider-card-${state.next}`);
    state.next += 1;
  }
  if (state.keys.length > count) state.keys.length = count;
  return state.keys;
}
