import { useMemo, useRef, useState } from 'react';
import { Cpu, Files, LayoutGrid, Plus, Save, Settings2, Workflow } from 'lucide-react';
import {
  api,
  AiProviderKind,
  ModelCatalogEntry,
  ProviderTuning,
  RuntimeSettings
} from '../api/client';
import {
  defaultProvider,
  isBuiltInProviderName,
  isOllamaCloudProvider,
  providerDefaults,
  recommendedModel,
  withModelDefaults
} from '../modelCatalog';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { ErrorState, LoadingState } from '../lib/states';
import { useResource } from '../lib/useResource';
import { ActionButton, PageHeader, errorToString, localizedErrorMessage, run } from '../lib/ui';
import { LanguageSelector } from '../lib/LanguageSelector';
import { useConfirm } from '../lib/ConfirmDialog';
import { useUnsavedChangesGuard } from '../lib/unsavedChanges';
import { activePaperless } from './paperless';
import { AiDefaultsSection } from './sections/AiDefaultsSection';
import { CompletionTagsSection } from './sections/CompletionTagsSection';
import { FieldsSection } from './sections/FieldsSection';
import { FirstRunWizard, firstRunWizardSteps } from './sections/FirstRunWizard';
import { MetadataSection } from './sections/MetadataSection';
import { ModelCatalogEditor } from './sections/ModelCatalogEditor';
import { NotificationsSection } from './sections/NotificationsSection';
import { OcrSection } from './sections/OcrSection';
import { PaperlessSection } from './sections/PaperlessSection';
import { ProviderCard, type ProviderFieldErrors } from './sections/ProviderCard';
import { SecuritySection } from './sections/SecuritySection';
import { TaggingSection } from './sections/TaggingSection';
import { UiSection } from './sections/UiSection';
import { WorkflowProcessingSection } from './sections/WorkflowProcessingSection';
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
import { sanitizeConnectionDetail } from './sections/helpers';
import type { ConnectionTestState, OllamaModelLoadState } from './sections/types';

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
  t: TFunction
): ProviderConfigurationValidation {
  const providers = settings.ai.providers;
  const providerErrors: ProviderFieldErrors[] = providers.map(() => ({}));
  const nameGroups = new Map<string, number[]>();

  providers.forEach((provider, index) => {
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

  const enabledMatches = (reference: string) => {
    const normalized = reference.trim().toLowerCase();
    return providers.filter(
      (provider) => provider.enabled && provider.name.trim().toLowerCase() === normalized
    );
  };
  const defaultProvider =
    enabledMatches(settings.ai.default_provider).length === 1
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
    if (enabledMatches(override.provider).length !== 1) {
      referenceErrors.push(
        t('settings.provider.validation.stage_invalid', {
          stage: override.stage,
          provider: override.provider.trim() || t('settings.provider.provider')
        })
      );
    }
  }

  const hasErrors =
    providerErrors.some((error) => Boolean(error.name || error.baseUrl)) ||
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
  const [providerBuiltIns, setProviderBuiltIns] = useState<boolean[]>([]);
  const [providerRemovalErrors, setProviderRemovalErrors] = useState<Record<number, string>>({});
  const [notificationWebhook, setNotificationWebhook] = useState('');
  const [ollamaModels, setOllamaModels] = useState<Record<number, OllamaModelLoadState>>({});
  const [paperlessTest, setPaperlessTest] = useState<ConnectionTestState | null>(null);
  const [providerTest, setProviderTest] = useState<ConnectionTestState | null>(null);
  const [notificationTest, setNotificationTest] = useState<ConnectionTestState | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const providerStateGeneration = useRef(0);
  const { confirm, dialog: confirmDialog } = useConfirm();

  // #423: the form is dirty when the draft differs from the last saved/loaded
  // settings or any write-only secret field holds typed input. Registered with
  // the navigation guard so a tab switch or reload asks before dropping it.
  const settingsChanged = useMemo(
    () => Boolean(settings && savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings)),
    [settings, savedSettings]
  );
  const dirty =
    settingsChanged ||
    token.trim() !== '' ||
    notificationWebhook.trim() !== '' ||
    Object.values(providerSecrets).some((secret) => secret.trim() !== '');
  useUnsavedChangesGuard(dirty);

  const loadOllamaModels = (index: number, providerName: string) => {
    const generation = providerStateGeneration.current;
    setOllamaModels((current) => ({
      ...current,
      [index]: {
        loading: true,
        loaded: current[index]?.loaded ?? false,
        models: current[index]?.models ?? [],
        error: null
      }
    }));
    return api
      .ollamaModels(providerName)
      .then((data) => {
        if (providerStateGeneration.current !== generation) return;
        setOllamaModels((current) => ({
          ...current,
          [index]: {
            loading: false,
            loaded: true,
            models: data.models,
            error: null
          }
        }));
      })
      .catch((err: unknown) => {
        if (providerStateGeneration.current !== generation) return;
        // Surface the real server error (e.g. "… requires an API key", a 401,
        // or an unreachable host) instead of always blaming Ollama — model
        // discovery now covers OpenAI/Anthropic/OpenAI-compatible too.
        const message = err instanceof Error && err.message ? err.message : t('settings.ollama.load_error');
        setOllamaModels((current) => ({
          ...current,
          [index]: {
            loading: false,
            loaded: true,
            models: current[index]?.models ?? [],
            error: message
          }
        }));
      });
  };

  const refreshInstalledOllamaModels = (nextSettings: RuntimeSettings) => {
    const targets = nextSettings.ai.providers
      .map((provider, index) => ({ provider, index }))
      .filter(
        ({ provider }) => provider.kind === 'ollama' && !isOllamaCloudProvider(provider) && Boolean(provider.name)
      );
    void Promise.allSettled(targets.map(({ provider, index }) => loadOllamaModels(index, provider.name)));
  };

  const initial = useResource((signal) => api.settings({ signal }), [], {
    onSuccess: (data) => {
      const nextSettings = withModelDefaults(data);
      setProviderBuiltIns(nextSettings.ai.providers.map((provider) => isBuiltInProviderName(provider.name)));
      setSettings(nextSettings);
      setSavedSettings(nextSettings);
      refreshInstalledOllamaModels(nextSettings);
    }
  });

  // Stable React keys for the provider cards. The name is edited in place,
  // so a name-based key remounted the card (and dropped focus) on every
  // keystroke. Keys grow with the list and shift on removal like the other
  // index-addressed provider state. #416
  const providerKeyState = useRef({ next: 0, keys: [] as string[] });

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
    update((s) => ({ ...s, ai: { ...s.ai, ...patch } }));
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
  const updateProvider = (index: number, patch: Partial<RuntimeSettings['ai']['providers'][number]>) =>
    update((s) => {
      const providers = [...s.ai.providers];
      const current = providers[index];
      providers[index] = { ...current, ...patch };
      const defaultProviderName =
        patch.name !== undefined && s.ai.default_provider === current.name
          ? patch.name
          : s.ai.default_provider;
      const activeDefaultProvider = s.ai.default_provider === current.name;
      return {
        ...s,
        ai: {
          ...s.ai,
          default_provider: defaultProviderName,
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
    setProviderBuiltIns((current) => [...current, false]);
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

  const providerKeys = syncProviderKeys(providerKeyState.current, settings.ai.providers.length);

  const removeProvider = async (index: number) => {
    const provider = settings.ai.providers[index];
    if (!provider || providerBuiltIns[index]) return;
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

    const interruptedLoads = settings.ai.providers.flatMap((entry, providerIndex) =>
      providerIndex !== index && ollamaModels[providerIndex]?.loading
        ? [
            {
              index: providerIndex > index ? providerIndex - 1 : providerIndex,
              providerName: entry.name
            }
          ]
        : []
    );
    providerStateGeneration.current += 1;
    providerKeyState.current.keys.splice(index, 1);
    setProviderBuiltIns((current) => current.filter((_, providerIndex) => providerIndex !== index));
    setProviderSecrets((current) => shiftIndexedProviderState(current, index));
    setOllamaModels((current) => shiftIndexedProviderState(current, index));
    setProviderRemovalErrors((current) => shiftIndexedProviderState(current, index));
    setProviderTest(null);
    update((current) => ({
      ...current,
      ai: {
        ...current.ai,
        providers: current.ai.providers.filter((_, providerIndex) => providerIndex !== index)
      }
    }));
    interruptedLoads.forEach(({ index: nextIndex, providerName }) => {
      void loadOllamaModels(nextIndex, providerName);
    });
  };

  const selectedDefaultProvider = defaultProvider(settings);
  const selectedDefaultProviderIndex = settings.ai.providers.findIndex(
    (provider) => provider.name === settings.ai.default_provider
  );
  const selectedProviderDraft =
    selectedDefaultProviderIndex >= 0 ? settings.ai.providers[selectedDefaultProviderIndex] : null;
  const selectedProviderModel =
    selectedProviderDraft?.kind === 'mineru'
      ? 'mineru'
      : selectedProviderDraft?.default_text_model?.trim() ||
        settings.ai.default_text_model.trim() ||
        recommendedModel(selectedDefaultProvider, 'text');
  const selectedProviderSecret =
    selectedDefaultProviderIndex >= 0 ? providerSecrets[selectedDefaultProviderIndex] : undefined;
  const providerValidation = validateProviderConfiguration(settings, t);

  const runPaperlessTest = () => {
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

  const saveSettings = () => {
    if (providerValidation.hasErrors) return;
    return run(
      setBusy,
      setError,
      () =>
        api
          .saveSettings(settings, token, providerSecretsByName(settings, providerSecrets), notificationWebhook)
          .then((saved) => {
            const nextSettings = withModelDefaults(saved);
            setProviderBuiltIns(
              nextSettings.ai.providers.map((provider) => isBuiltInProviderName(provider.name))
            );
            setSettings(nextSettings);
            setSavedSettings(nextSettings);
            setToken('');
            setProviderSecrets({});
            setNotificationWebhook('');
            setResult(t('generic.saved'));
            refreshInstalledOllamaModels(nextSettings);
          }),
      t
    );
  };

  return (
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
            {key === 'models' && providerValidation.hasErrors && <span className="form-error">!</span>}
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
            <WorkflowProcessingSection value={settings.workflow} onChange={updateWorkflow} />
            <OcrSection value={settings.ocr} onChange={updateOcr} />
          </div>
        </div>
        <div className="settings-grid" hidden={!show('documents')}>
          <TaggingSection value={settings.tagging} onChange={updateTagging} />
          <FieldsSection value={settings.fields} onChange={updateFields} />
          <MetadataSection value={settings.metadata} onChange={updateMetadata} />
        </div>
        <div className="settings-column" hidden={!show('models')}>
          <AiDefaultsSection
            ai={settings.ai}
            onChange={updateAi}
            selectedProvider={selectedDefaultProvider}
            ollamaState={ollamaModels[selectedDefaultProviderIndex]}
            onSelectDefaultProvider={selectDefaultProvider}
            onRefreshModels={() => loadOllamaModels(selectedDefaultProviderIndex, selectedDefaultProvider.name)}
            test={providerTest}
            onTest={runProviderTest}
            errors={{
              defaultProvider: providerValidation.defaultProvider,
              ollamaBaseUrl: providerValidation.ollamaBaseUrl
            }}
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
                provider={provider}
                catalog={settings.ai.model_catalog}
                globals={settings}
                ollamaState={ollamaModels[index]}
                secret={providerSecrets[index] ?? ''}
                onSecretChange={(value) => {
                  setResult(null);
                  setProviderSecrets((current) => ({ ...current, [index]: value }));
                }}
                onChangeProvider={(patch) => updateProvider(index, patch)}
                onChangeTuning={(patch) => updateProviderTuning(index, patch)}
                onResetTuningBlock={(fields) => resetProviderTuningBlock(index, fields)}
                onRefreshModels={() => loadOllamaModels(index, provider.name)}
                errors={providerValidation.providerErrors[index]}
                builtIn={providerBuiltIns[index] ?? false}
                removalError={providerRemovalErrors[index]}
                onRemove={() => void removeProvider(index)}
              />
            ))}
          </div>
          <ModelCatalogEditor catalog={settings.ai.model_catalog} onChange={updateCatalog} />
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
          <UiSection value={settings.ui} onChange={updateUi} />
        </div>
      </fieldset>
      {/* #423: sticky save bar so Save is always reachable on this long page,
          with a dirty indicator announced politely when it changes. */}
      <div className="toolbar settings-save-bar" role="region" aria-label={t('settings.save_bar')}>
        <span className="settings-save-state" role="status" aria-live="polite">
          {dirty ? (
            <span className="dirty-pill">{t('settings.unsaved_changes')}</span>
          ) : result ? (
            <span className="result">{result}</span>
          ) : (
            <span className="field-hint">{t('settings.all_saved')}</span>
          )}
        </span>
        <ActionButton
          icon={<Save />}
          label={t('generic.save')}
          busy={busy}
          disabled={providerValidation.hasErrors}
          onClick={saveSettings}
        />
        {providerValidation.hasErrors && (
          <div className="settings-validation-summary" role="alert">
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
      </div>
      {confirmDialog}
    </section>
  );
}

function syncProviderKeys(state: { next: number; keys: string[] }, count: number): string[] {
  while (state.keys.length < count) {
    state.keys.push(`provider-card-${state.next}`);
    state.next += 1;
  }
  if (state.keys.length > count) state.keys.length = count;
  return state.keys;
}
