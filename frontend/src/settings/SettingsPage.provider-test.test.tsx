import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  api,
  type ProviderTestRequest,
  type ProviderTuning,
  type RuntimeSettings
} from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { clickOnMount } from '../test/clickOnMount';
import { axe, toHaveNoViolations } from 'jest-axe';

expect.extend(toHaveNoViolations);

async function answerRemoveDialog(answer: 'Cancel' | 'Remove Provider') {
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: answer }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  return dialog;
}

const apiState = vi.hoisted(() => ({ savedSettings: null as RuntimeSettings | null }));

const savedSecretId = '11111111-1111-4111-8111-111111111111';
const initialTuning: ProviderTuning = {
  worker_concurrency: 4,
  consensus_secondary_text_model: null,
  consensus_date_tolerance_days: null,
  text_num_ctx: null,
  vision_num_ctx: null,
  reasoning_effort: 'high',
  max_output_tokens: 1024,
  structured_output: 'auto',
  ocr_page_limit: null,
  hourly_document_limit: null,
  daily_document_limit: null,
  metadata_confidence_threshold: null,
  title_confidence_threshold: null,
  correspondent_confidence_threshold: null,
  document_type_confidence_threshold: null,
  document_date_confidence_threshold: null,
  tags_confidence_threshold: null,
  fields_confidence_threshold: null,
  max_tags: null,
  allowed_list_max: null,
  request_timeout_seconds: 90
};

function settingsFixture(): RuntimeSettings {
  return {
    paperless: {
      base_url: 'http://paperless:8000',
      public_url: null,
      token_secret_id: null,
      timeout_seconds: 30,
      login_bridge_enabled: false,
      delta_sync_enabled: false,
      delta_sync_overlap_minutes: 5,
      active_archive: 'default',
      archive_profiles: []
    },
    ai: {
      default_provider: 'draft-provider',
      ollama_base_url: 'http://ollama:11434',
      default_text_model: 'saved-model',
      default_vision_model: 'saved-vision',
      stage_models: [],
      providers: [
        {
          name: 'draft-provider',
          kind: 'openai',
          base_url: 'https://saved.example.test/v1',
          default_text_model: 'saved-model',
          default_vision_model: 'saved-vision',
          cost_per_1m_input_tokens_usd: null,
          cost_per_1m_output_tokens_usd: null,
          secret_id: savedSecretId,
          enabled: true,
          tuning: { ...initialTuning }
        }
      ],
      external_provider_warning_acknowledged: true,
      requeue_vision_crashes_on_startup: true,
      ollama_vision_num_ctx: 8192,
      ollama_text_num_ctx: 32768,
      consensus_date_tolerance_days: 1,
      model_catalog: [
        {
          provider_kind: 'openai_compatible',
          capability: 'text',
          model_id: 'draft-model',
          label: 'Draft model',
          recommended: true,
          usage_tier: 'medium',
          context: 'test',
          modality: 'text',
          best_for: 'provider draft tests'
        }
      ]
    },
    security: {
      audit_retention_days: 365,
      ai_artifact_retention_days: 30,
      runs_retention_days: 365,
      ai_artifact_storage: 'redacted',
      api_token_expiry_required: false,
      api_token_default_ttl_days: 30,
      api_token_max_ttl_days: 365
    },
    notifications: {
      enabled: false,
      webhook_url_secret_id: null,
      review_queue_threshold: 50,
      repeated_failure_threshold: 5,
      cooldown_minutes: 30
    },
    workflow: {
      mode: 'manual_review',
      paused: false,
      dry_run: false,
      hourly_document_limit: null,
      daily_document_limit: null,
      tags: {},
      rules: { include_tags: [], exclude_tags: [] },
      enabled_stages: ['ocr', 'metadata'],
      fallback_to_review_on_validation_failure: true
    },
    ocr: { page_limit: 25, min_chars: 200, renderer: 'pdfium', language_hint: null },
    tagging: {
      max_tags: 6,
      allow_new_tags: false,
      confidence_threshold: 0.7,
      old_tag_strategy: 'keep_all',
      tag_output_language: 'en'
    },
    metadata: {
      overwrite_existing_correspondent: false,
      overwrite_existing_document_type: false,
      overwrite_existing_document_date: false,
      allow_new_correspondents: false,
      allow_new_document_types: false,
      confidence_threshold: 0.7,
      document_date_confidence_threshold: 0.7
    },
    fields: { max_fields: 10, confidence_threshold: 0.7, mappings: [] },
    ocr_correction: { enabled: false, confidence_threshold: 0.7 }
  } as unknown as RuntimeSettings;
}

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      paperlessCustomFields: vi.fn(async () => ({ items: [], truncated: false })),
      settings: vi.fn(async () => apiState.savedSettings ?? settingsFixture()),
      aiRuntimeHints: vi.fn(async (provider: string) => ({
        provider, reachable: true, version: 'test-server-1', loaded_models: []
      })),
      ollamaModels: vi.fn(async () => ({ provider: 'ollama', models: [] })),
      saveSettings: vi.fn(async (settings: RuntimeSettings) => {
        apiState.savedSettings = settings;
        return settings;
      }),
      testPaperless: vi.fn(),
      testNotification: vi.fn(),
      testProvider: vi.fn(async (input: ProviderTestRequest) => ({
        ok: true,
        provider: input.name,
        model: input.model
      }))
    }
  };
});

const testProviderMock = vi.mocked(api.testProvider);
const saveSettingsMock = vi.mocked(api.saveSettings);
const ollamaModelsMock = vi.mocked(api.ollamaModels);

describe('<SettingsPage> provider draft test', () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    apiState.savedSettings = null;
    vi.mocked(api.aiRuntimeHints).mockClear();
    testProviderMock.mockClear();
    saveSettingsMock.mockClear();
    ollamaModelsMock.mockReset();
    ollamaModelsMock.mockResolvedValue({ provider: 'ollama', models: [] });
  });

  it('blocks negative token rates and keeps zero and fractional rates distinct', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const provider = within(await screen.findByRole('group', { name: 'draft-provider' }));
    const input = provider.getByLabelText('Input $/1M tokens');
    const output = provider.getByLabelText('Output $/1M tokens');
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.change(input, { target: { value: '-0.1' } });
    fireEvent.change(output, { target: { value: '-1' } });
    expect(save).toBeDisabled();
    expect(input).toHaveAccessibleDescription(/Enter a price/);
    expect(output).toHaveAccessibleDescription(/Enter a price/);
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.change(output, { target: { value: '0.00001' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const saved = saveSettingsMock.mock.calls[0][0].ai?.providers?.find((p) => p.name === 'draft-provider');
    expect(saved?.cost_per_1m_input_tokens_usd).toBe(0);
    expect(saved?.cost_per_1m_output_tokens_usd).toBe(0.00001);
  });

  it('preserves unfinished prices across sections and only sends parsed amounts or intentional blanks', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const provider = within(await screen.findByRole('group', { name: 'draft-provider' }));
    const rate = provider.getByLabelText('Input $/1M tokens');
    const budget = screen.getByLabelText('Monthly AI cost budget (USD)');
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.change(rate, { target: { value: '1e' } });
    fireEvent.blur(rate);
    expect(screen.getByText('Unsaved changes')).toBeVisible();
    fireEvent.change(budget, { target: { value: '1000000001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Workflow' }));
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check providers' }));
    await waitFor(() => expect(rate).toHaveFocus());
    expect(rate).toHaveValue('1e');
    fireEvent.change(rate, { target: { value: '0,05' } });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check budget' }));
    await waitFor(() => expect(budget).toHaveFocus());
    expect(budget).toHaveAccessibleDescription(/Enter a positive amount/);
    fireEvent.change(budget, { target: { value: '10,25' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const saved = saveSettingsMock.mock.calls[0][0];
    expect(saved.ai?.providers?.find((p) => p.name === 'draft-provider')?.cost_per_1m_input_tokens_usd).toBe(0.05);
    expect(saved.ui?.monthly_cost_budget_usd).toBe(10.25);
    fireEvent.change(budget, { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(2));
    expect(saveSettingsMock.mock.calls[1][0].ui?.monthly_cost_budget_usd).toBeNull();
  });

  it('reveals a duplicate ID beyond the first page even after filtering, collapsing and changing sections', async () => {
    const fixture = settingsFixture();
    const base = fixture.ai.model_catalog[0];
    fixture.ai.model_catalog.push(...Array.from({ length: 20 }, (_, i) => ({ ...base, model_id: `custom-${i}` })));
    fixture.ai.model_catalog.push({ ...base, model_id: '  draft-model ' });
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const check = await screen.findByRole('button', { name: 'Check catalog' });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.click(check);
    const duplicate = await screen.findByRole('textbox', { name: 'Model ID', description: /row 1 / });
    expect(duplicate).toHaveValue('  draft-model ');
    expect(duplicate).toHaveFocus();
    fireEvent.change(duplicate, { target: { value: '' } });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search models or providers' }), { target: { value: 'invisible' } });
    expect(duplicate).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(/Model catalog \(/));
    fireEvent.click(screen.getByRole('button', { name: 'Workflow' }));
    expect(save).toBeDisabled();
    fireEvent.click(check);
    const invalid = await screen.findByRole('textbox', { name: 'Model ID', description: 'Enter a model ID.' });
    expect(invalid).toHaveFocus();
    fireEvent.change(invalid, { target: { value: '  My/Model ' } });
    fireEvent.blur(invalid);
    expect(invalid).toHaveValue('My/Model');
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    expect(saveSettingsMock.mock.calls[0][0].ai?.model_catalog?.[21]?.model_id).toBe('My/Model');
  });

  it('sets a stage model independently, clears it on provider change and preserves other mappings', async () => {
    const fixture = settingsFixture();
    const apply = { stage: 'apply' as const, provider: 'draft-provider', model: 'legacy' };
    fixture.ai.stage_models = [apply, { stage: 'ocr', provider: 'draft-provider', model: 'pinned' }];
    fixture.workflow.enabled_stages = ['ocr'];
    fixture.ai.providers.push({
      ...fixture.ai.providers[0], name: 'other', kind: 'openai_compatible', default_text_model: 'other-model'
    });
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const models = within(await screen.findByRole('group', { name: 'Models by stage' }));
    expect(models.getByText('Inactive')).toBeVisible();
    expect(models.getByLabelText('OCR model ID')).toHaveValue('pinned');
    const metadata = models.getByLabelText('Metadata provider');
    expect(metadata).toHaveValue('');
    expect(within(metadata).queryByRole('option', { name: 'ollama-cloud' })).toBeNull();
    fireEvent.change(metadata, { target: { value: 'draft-provider' } });
    const input = models.getByLabelText('Metadata model ID');
    expect(input).toHaveAttribute('placeholder', 'saved-model');
    fireEvent.change(input, { target: { value: 'custom/local:1' } });
    fireEvent.change(metadata, { target: { value: 'other' } });
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'other-model');
    expect((input as HTMLInputElement).list?.querySelector('[value="draft-model"]')).not.toBeNull();
    fireEvent.change(input, { target: { value: 'custom/extra:latest' } });
    fireEvent.change(models.getByLabelText('OCR provider'), { target: { value: '' } });
    expect(models.queryByLabelText('OCR model ID')).toBeNull();
    expect(models.getByText('saved-vision')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const saved = saveSettingsMock.mock.calls[0][0];
    expect(saved.ai?.stage_models).toEqual([
      apply, { stage: 'metadata', provider: 'other', model: 'custom/extra:latest' }
    ]);
    expect(saved.ai?.default_provider).toBe('draft-provider');
    expect(saved.workflow?.enabled_stages).toEqual(['ocr']);
  });

  it('requires a text provider when an enabled metadata step inherits a vision-only default', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers.push({ ...fixture.ai.providers[0], name: 'pdf', kind: 'mineru' });
    fixture.ai.default_provider = 'pdf';
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const models = within(await screen.findByRole('group', { name: 'Models by stage' }));
    const metadata = models.getByLabelText('Metadata provider');
    expect(metadata).toHaveAccessibleDescription(/MinerU only supports OCR/);
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check providers' }));
    await waitFor(() => expect(metadata).toHaveFocus());
    fireEvent.change(metadata, { target: { value: 'draft-provider' } });
    expect(save).toBeEnabled();
    fireEvent.change(metadata, { target: { value: '' } });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Default provider'), { target: { value: 'draft-provider' } });
    expect(save).toBeEnabled();
  });

  it('offers MinerU only for OCR and lets the user repair a stale provider without losing the other stage', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers.push({ ...fixture.ai.providers[0], name: 'pdf', kind: 'mineru' });
    fixture.ai.stage_models = [{ stage: 'metadata', provider: 'gone', model: 'obsolete' }];
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const models = within(await screen.findByRole('group', { name: 'Models by stage' }));
    const metadata = models.getByLabelText('Metadata provider');
    expect(within(metadata).queryByRole('option', { name: 'pdf' })).toBeNull();
    expect(metadata).toHaveAttribute('aria-invalid', 'true');
    expect(metadata).toHaveValue('gone');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(models.getByLabelText('OCR provider'), { target: { value: 'pdf' } });
    expect(models.queryByLabelText('OCR model ID')).toBeNull();
    fireEvent.change(metadata, { target: { value: 'draft-provider' } });
    expect(metadata).not.toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    expect(saveSettingsMock.mock.calls[0][0].ai?.stage_models).toEqual([
      { stage: 'metadata', provider: 'draft-provider', model: '' },
      { stage: 'ocr', provider: 'pdf', model: 'mineru' }
    ]);
  });

  it('preserves intentional model inheritance on an unrelated save', async () => {
    const fixture = settingsFixture();
    fixture.ai.default_text_model = '';
    fixture.ai.providers.push({
      ...fixture.ai.providers[0], name: 'other', default_text_model: null, default_vision_model: null, secret_id: null
    });
    fixture.ai.stage_models = [{ stage: 'ocr', provider: 'other', model: '' }];
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    await screen.findByRole('group', { name: 'other' });
    fireEvent.change(screen.getByLabelText('Hourly document limit'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const saved = saveSettingsMock.mock.calls[0][0].ai;
    expect(saved?.default_text_model).toBe('');
    expect(saved?.providers?.[1]).toMatchObject({ default_text_model: null, default_vision_model: null });
    expect(saved?.stage_models).toEqual(fixture.ai.stage_models);
  });

  it('keeps existing stage references and explicit model IDs attached on provider rename', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers.push({ ...fixture.ai.providers[0], name: 'other', secret_id: null });
    fixture.ai.stage_models = [
      { stage: 'ocr', provider: 'draft-provider', model: 'pinned-vision' },
      { stage: 'metadata', provider: 'other', model: '' }
    ];
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const card = await screen.findByRole('group', { name: 'draft-provider' });
    const name = within(card).getByRole('textbox', { name: 'Name' });
    fireEvent.change(name, { target: { value: '' } });
    fireEvent.change(name, { target: { value: 'other' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(name, { target: { value: 'renamed' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const saved = saveSettingsMock.mock.calls[0][0].ai;
    expect(saved?.default_provider).toBe('renamed');
    expect(saved?.stage_models).toEqual([
      { stage: 'ocr', provider: 'renamed', model: 'pinned-vision' },
      { stage: 'metadata', provider: 'other', model: '' }
    ]);
  });

  it('keeps an unavailable default visible so the first enabled provider can be selected as a repair', async () => {
    const fixture = settingsFixture();
    fixture.ai.default_provider = 'removed';
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const defaults = within(await screen.findByRole('group', { name: 'AI Defaults' }));
    const provider = defaults.getByLabelText('Default provider');
    expect(provider).toHaveValue('removed');
    expect(screen.getByText('Settings need attention')).toBeVisible();
    expect(screen.queryByText('All changes saved')).toBeNull();
    expect(defaults.getByRole('button', { name: 'Test' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Workflow' }));
    expect(provider).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Check providers' }));
    await waitFor(() => expect(provider).toHaveFocus());
    expect(provider).toBeVisible();
    fireEvent.change(provider, { target: { value: 'draft-provider' } });
    expect(provider).toHaveValue('draft-provider');
    expect(screen.queryByRole('button', { name: 'Check providers' })).toBeNull();
    expect(defaults.getByLabelText('Default text model')).toHaveValue('saved-model');
    expect(defaults.getByLabelText('Default vision model')).toHaveValue('saved-vision');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('tests the effective Ollama address and global model even if older provider defaults differ', async () => {
    const fixture = settingsFixture();
    fixture.ai.default_provider = 'ollama';
    fixture.ai.providers[0] = {
      ...fixture.ai.providers[0], kind: 'ollama', name: 'ollama', base_url: 'http://old:11434',
      default_text_model: 'provider-model', secret_id: null
    };
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const defaults = within(await screen.findByRole('group', { name: 'AI Defaults' }));
    const ollama = within(screen.getByRole('group', { name: 'ollama' }));
    const url = defaults.getByLabelText('Ollama URL');
    const endpoint = ollama.getByLabelText('Base URL');
    fireEvent.change(url, { target: { value: 'http://draft:11434' } });
    fireEvent.click(defaults.getByRole('button', { name: 'Test' }));
    await waitFor(() => expect(testProviderMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'saved-model', base_url: 'http://draft:11434'
    })));
    expect(endpoint).toHaveValue('http://draft:11434');
    fireEvent.change(endpoint, { target: { value: 'http://new:11434' } });
    expect(url).toHaveValue('http://new:11434');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const saved = saveSettingsMock.mock.calls[0][0].ai;
    expect(saved?.providers?.[0].base_url).toBe('http://new:11434');
    expect(saved?.ollama_base_url).toBe('http://new:11434');
  });

  it.each([
    ['AI Defaults', 'testProvider', 'Provider connection works'],
    ['Paperless', 'testPaperless', 'Paperless connection works'],
    ['Notifications', 'testNotification', 'Notification webhook works']
  ] as const)('keeps the first %s check active until it completes', async (name, method, success) => {
    const request = vi.mocked(api[method]);
    let finish!: () => void;
    request.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ ok: true, provider: 'draft-provider', model: 'saved-model' });
    }));
    const { SettingsPage } = await import('./SettingsPage');
    const button = await clickOnMount(
      () => {
        const group = screen.queryByRole('group', { name });
        return group && within(group).queryByRole('button', { name: 'Test' });
      },
      async () => {
        render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
        await screen.findByRole('group', { name });
      }
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    await act(async () => finish());
    expect(await screen.findByText(success)).toBeVisible();
    expect(button).toBeEnabled();
  });

  it('does not show successful checks for an obsolete draft after an edit', async () => {
    let finish!: () => void;
    testProviderMock.mockImplementationOnce((input) => new Promise((resolve) => {
      finish = () => resolve({ ok: true, provider: input.name, model: input.model });
    }));
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const defaults = within(await screen.findByRole('group', { name: 'AI Defaults' }));
    const card = within(screen.getByRole('group', { name: 'draft-provider' }));
    const test = defaults.getByRole('button', { name: 'Test' });
    fireEvent.click(test);
    expect(test).toBeDisabled();
    fireEvent.change(card.getByLabelText('Base URL'), { target: { value: 'https://new.example.test' } });
    await act(async () => finish());
    expect(defaults.queryByText('Provider connection works')).not.toBeInTheDocument();
    fireEvent.click(test);
    expect(await defaults.findByText('Provider connection works')).toBeVisible();
    fireEvent.change(card.getByLabelText('Name'), { target: { value: 'new-name' } });
    expect(defaults.queryByText('Provider connection works')).not.toBeInTheDocument();
  });

  it('sends the visible unsaved provider, model, tuning, and transient secret', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    let providerCard = await screen.findByRole('group', { name: 'draft-provider' });
    fireEvent.change(within(providerCard).getByRole('combobox', { name: 'Kind' }), {
      target: { value: 'openai_compatible' }
    });
    fireEvent.change(within(providerCard).getByRole('textbox', { name: 'Base URL' }), {
      target: { value: 'https://draft.example.test/v1' }
    });
    fireEvent.change(within(providerCard).getByRole('combobox', { name: 'draft-provider text model' }), {
      target: { value: 'draft-model' }
    });
    fireEvent.change(within(providerCard).getByLabelText('API key'), {
      target: { value: 'transient-draft-secret' }
    });
    fireEvent.click(within(providerCard).getByText('Tuning'));
    const maxOutput = await within(providerCard).findByRole('spinbutton', {
      name: /^Max output tokens \(max_tokens\)/
    });
    fireEvent.change(maxOutput, { target: { value: '777' } });
    fireEvent.blur(maxOutput);
    fireEvent.change(within(providerCard).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'renamed-provider' }
    });
    providerCard = await screen.findByRole('group', { name: 'renamed-provider' });

    const aiDefaults = screen.getByRole('group', { name: 'AI Defaults' });
    fireEvent.click(within(aiDefaults).getByRole('button', { name: 'Test' }));

    await waitFor(() =>
      expect(testProviderMock).toHaveBeenCalledWith({
        name: 'renamed-provider',
        kind: 'openai_compatible',
        base_url: 'https://draft.example.test/v1',
        model: 'draft-model',
        tuning: { ...initialTuning, max_output_tokens: 777 },
        secret_id: savedSecretId,
        secret: 'transient-draft-secret'
      })
    );
    expect(await screen.findByText(/renamed-provider.*draft-model/i)).toBeInTheDocument();
  });

  it('blocks saving and identifies conflicting providers and invalid active URLs', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    await screen.findByRole('group', { name: 'draft-provider' });
    fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }));

    let addedProvider = screen.getByRole('group', { name: /^provider-\d+$/ });
    fireEvent.change(within(addedProvider).getByRole('textbox', { name: 'Name' }), {
      target: { value: ' DRAFT-PROVIDER ' }
    });
    addedProvider = screen.getByRole('group', { name: 'DRAFT-PROVIDER' });
    fireEvent.change(within(addedProvider).getByRole('textbox', { name: 'Base URL' }), {
      target: { value: 'not-a-url' }
    });

    expect(screen.getAllByText(/conflicts with provider/i)).toHaveLength(2);
    expect(within(addedProvider).getByText(/valid HTTP\(S\) base URL/i)).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/fix the provider configuration errors before saving/i)).toBeInTheDocument();

    fireEvent.click(save);
    expect(saveSettingsMock).not.toHaveBeenCalled();
  });

  it('removes an unreferenced custom provider without shifting successor drafts and persists on reload', async () => {
    const { SettingsPage, shiftIndexedProviderState } = await import('./SettingsPage');
    expect(
      shiftIndexedProviderState(
        {
          2: { models: ['removed-model'] },
          3: { models: ['successor-model'] }
        },
        2
      )
    ).toEqual({ 2: { models: ['successor-model'] } });
    const firstRender = render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    await screen.findByRole('group', { name: 'draft-provider' });
    fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }));
    let added = screen.getByRole('group', { name: /^provider-\d+$/ });
    const removedName = within(added).getByRole('textbox', { name: 'Name' }).getAttribute('value')!;
    fireEvent.change(within(added).getByRole('textbox', { name: 'Base URL' }), {
      target: { value: 'https://removed.example.test/v1' }
    });
    fireEvent.change(within(added).getByLabelText('API key'), {
      target: { value: 'removed-draft-secret' }
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }));
    const customProviders = screen.getAllByRole('group', { name: /^provider-\d+$/ });
    added = customProviders.find(
      (card) => within(card).getByRole('textbox', { name: 'Name' }).getAttribute('value') !== removedName
    )!;
    const successorName = within(added).getByRole('textbox', { name: 'Name' }).getAttribute('value')!;
    fireEvent.change(within(added).getByRole('textbox', { name: 'Base URL' }), {
      target: { value: 'https://successor.example.test/v1' }
    });
    fireEvent.change(within(added).getByLabelText('API key'), {
      target: { value: 'successor-draft-secret' }
    });

    const removedCard = screen.getByRole('group', { name: removedName });
    fireEvent.click(within(removedCard).getByRole('button', { name: 'Remove Provider' }));
    await answerRemoveDialog('Cancel');
    expect(screen.getByRole('group', { name: removedName })).toBeInTheDocument();
    expect(saveSettingsMock).not.toHaveBeenCalled();

    fireEvent.click(within(removedCard).getByRole('button', { name: 'Remove Provider' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveAccessibleDescription(new RegExp(`${removedName}.*Save`, 's'));
    expect(await axe(dialog)).toHaveNoViolations();
    await answerRemoveDialog('Remove Provider');

    await waitFor(() => expect(screen.queryByRole('group', { name: removedName })).not.toBeInTheDocument());
    const successorCard = screen.getByRole('group', { name: successorName });
    expect(within(successorCard).getByLabelText('API key')).toHaveValue('successor-draft-secret');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const [saved, , submittedSecrets] = saveSettingsMock.mock.calls[0];
    const savedProviders = saved.ai?.providers ?? [];
    expect(savedProviders.map((provider) => provider.name)).not.toContain(removedName);
    expect(savedProviders.map((provider) => provider.name)).toContain(successorName);
    expect(submittedSecrets).toEqual({ [successorName]: 'successor-draft-secret' });

    firstRender.unmount();
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );
    expect(await screen.findByRole('group', { name: successorName })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: removedName })).not.toBeInTheDocument();
  });

  it('keeps built-ins disable-only and explains why referenced custom providers cannot be removed', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const referenced = await screen.findByRole('group', { name: 'draft-provider' });
    fireEvent.click(within(referenced).getByRole('button', { name: 'Remove Provider' }));
    expect(within(referenced).getByText(/cannot be removed.*default provider/i)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    const builtIn = screen.getByRole('group', { name: 'ollama-cloud' });
    expect(within(builtIn).queryByRole('button', { name: 'Remove Provider' })).not.toBeInTheDocument();
    expect(within(builtIn).getByText(/built-in providers cannot be removed.*disable/i)).toBeInTheDocument();
    expect(within(builtIn).getByRole('textbox', { name: 'Name' })).toBeDisabled();
  });

  it('renders the disabled SGLang MiniMax M3 preset and blocks enabling it without a URL', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const preset = await screen.findByRole('group', { name: 'sglang-minimax-m3' });
    expect(within(preset).getByRole('textbox', { name: 'Name' })).toBeDisabled();
    expect(within(preset).getByRole('combobox', { name: 'Kind' })).toBeDisabled();
    expect(within(preset).getByRole('combobox', { name: 'Kind' })).toHaveValue(
      'openai_compatible'
    );
    expect(within(preset).getByRole('textbox', { name: 'Base URL' })).toHaveValue('');
    expect(within(preset).getByRole('combobox', { name: 'sglang-minimax-m3 text model' })).toHaveValue(
      'ressl/MiniMax-M3-uncensored-NVFP4'
    );
    expect(
      within(preset).getByRole('combobox', { name: 'sglang-minimax-m3 vision model' })
    ).toBeEnabled();
    expect(
      within(preset).getByRole('combobox', { name: 'sglang-minimax-m3 vision model' })
    ).toHaveValue('ressl/MiniMax-M3-uncensored-NVFP4');
    expect(within(preset).getByRole('checkbox', { name: 'Enabled' })).not.toBeChecked();
    expect(within(preset).queryByRole('button', { name: 'Remove Provider' })).not.toBeInTheDocument();

    fireEvent.click(within(preset).getByRole('checkbox', { name: 'Enabled' }));

    expect(within(preset).getByText(/requires a Base URL/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('synchronizes active default models when the selected provider card changes', async () => {
    const fixture = settingsFixture();
    fixture.ai.default_provider = 'sglang-minimax-m3';
    fixture.ai.default_text_model = 'qwen3:8b';
    fixture.ai.default_vision_model = 'qwen2.5vl:7b';
    fixture.ai.providers.push({
      name: 'sglang-minimax-m3',
      kind: 'openai_compatible',
      base_url: 'https://sglang.example.test/v1',
      default_text_model: 'ressl/MiniMax-M3-uncensored-NVFP4',
      default_vision_model: 'ressl/MiniMax-M3-uncensored-NVFP4',
      cost_per_1m_input_tokens_usd: null,
      cost_per_1m_output_tokens_usd: null,
      secret_id: null,
      enabled: true,
      tuning: { ...initialTuning }
    });
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const preset = await screen.findByRole('group', { name: 'sglang-minimax-m3' });
    const textModel = within(preset).getByRole('combobox', {
      name: 'sglang-minimax-m3 text model'
    });
    const visionModel = within(preset).getByRole('combobox', {
      name: 'sglang-minimax-m3 vision model'
    });
    fireEvent.change(textModel, { target: { value: 'qwen3:14b' } });
    fireEvent.change(textModel, {
      target: { value: 'ressl/MiniMax-M3-uncensored-NVFP4' }
    });
    fireEvent.change(visionModel, { target: { value: 'qwen2.5vl:32b' } });
    fireEvent.change(visionModel, {
      target: { value: 'ressl/MiniMax-M3-uncensored-NVFP4' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(saveSettingsMock).toHaveBeenCalledTimes(1));
    const [saved] = saveSettingsMock.mock.calls[0];
    expect(saved.ai).toBeDefined();
    const savedAi = saved.ai!;
    expect(savedAi.default_text_model).toBe('ressl/MiniMax-M3-uncensored-NVFP4');
    expect(savedAi.default_vision_model).toBe('ressl/MiniMax-M3-uncensored-NVFP4');
    expect(
      savedAi.providers?.find((provider) => provider.name === 'sglang-minimax-m3')
    ).toMatchObject({
      default_text_model: 'ressl/MiniMax-M3-uncensored-NVFP4',
      default_vision_model: 'ressl/MiniMax-M3-uncensored-NVFP4'
    });
  });

  it('blocks removal when a stage still references the custom provider', async () => {
    const fixture = settingsFixture();
    fixture.ai.default_provider = 'ollama-cloud';
    fixture.ai.stage_models = [
      { stage: 'metadata', provider: 'draft-provider', model: 'saved-model' }
    ];
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const referenced = await screen.findByRole('group', { name: 'draft-provider' });
    fireEvent.click(within(referenced).getByRole('button', { name: 'Remove Provider' }));
    expect(within(referenced).getByText(/cannot be removed.*stage metadata/i)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('keeps a custom provider editable and removable after a reserved-name draft', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    await screen.findByRole('group', { name: 'draft-provider' });
    fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }));
    const custom = screen.getByRole('group', { name: /^provider-\d+$/ });
    const name = within(custom).getByRole('textbox', { name: 'Name' });
    fireEvent.change(name, { target: { value: ' OPENAI ' } });

    const renamedCustom = screen.getByRole('group', { name: 'OPENAI' });
    expect(within(renamedCustom).getByRole('textbox', { name: 'Name' })).toBeEnabled();
    expect(
      within(renamedCustom).getByRole('button', { name: 'Remove Provider' })
    ).toBeInTheDocument();
  });

  it('keeps the provider name input mounted and focused while renaming (#416)', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const card = await screen.findByRole('group', { name: 'draft-provider' });
    const name = within(card).getByRole('textbox', { name: 'Name' });
    name.focus();
    fireEvent.change(name, { target: { value: 'draft-provider-renamed' } });
    fireEvent.change(name, { target: { value: 'draft-provider-renamed-again' } });

    const renamed = screen.getByRole('group', { name: 'draft-provider-renamed-again' });
    const renamedInput = within(renamed).getByRole('textbox', { name: 'Name' });
    expect(renamedInput).toBe(name);
    expect(renamedInput).toHaveFocus();
  });

  it('only looks up local runtime hints on demand, using the saved connection after a rename', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers[0].kind = 'ollama';
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const card = within(await screen.findByRole('group', { name: 'draft-provider' }));
    const toggle = card.getByText('Tuning');
    expect(card.queryByText('Worker concurrency')).toBeNull();
    expect(api.aiRuntimeHints).not.toHaveBeenCalled();
    fireEvent.change(card.getByRole('textbox', { name: 'Name' }), { target: { value: 'local-rename' } });
    fireEvent.click(toggle);
    expect(await card.findByText('test-server-1')).toBeVisible();
    expect(api.aiRuntimeHints).toHaveBeenCalledWith('draft-provider', { signal: expect.any(AbortSignal) });
    const signal = vi.mocked(api.aiRuntimeHints).mock.calls[0][1]?.signal;
    const concurrency = card.getByText('Worker concurrency').closest('label')!.querySelector('input')!;
    fireEvent.change(concurrency, { target: { value: '6' } });
    fireEvent.click(toggle);
    await waitFor(() => expect(signal?.aborted).toBe(true));
    expect(concurrency.isConnected).toBe(true);
    fireEvent.change(card.getByRole('textbox', { name: 'Base URL' }), { target: { value: 'http://other.test' } });
    fireEvent.click(toggle);
    await waitFor(() => expect(concurrency).toBeVisible());
    expect(concurrency).toHaveDisplayValue('6');
    expect(card.queryByText('test-server-1')).toBeNull();
    expect(api.aiRuntimeHints).toHaveBeenCalledTimes(1);
  });

  it('keeps model discovery on the saved connection and ignores a late list after saving', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers[0].kind = 'ollama';
    apiState.savedSettings = fixture;
    let finish!: () => void;
    ollamaModelsMock.mockImplementationOnce((provider) => new Promise((resolve) => {
      finish = () => resolve({ provider, models: [{ name: 'obsolete-model' }] });
    }));
    ollamaModelsMock.mockImplementation(async (provider) => ({
      provider, models: [{ name: 'fresh-model' }]
    }));
    const { SettingsPage } = await import('./SettingsPage');
    render(<I18nProvider><SettingsPage setError={vi.fn()} /></I18nProvider>);
    const card = within(await screen.findByRole('group', { name: 'draft-provider' }));
    const reload = card.getAllByRole('button', { name: 'Reload installed Ollama models' })[0];
    expect(reload).toBeDisabled();
    fireEvent.change(card.getByLabelText('Base URL'), { target: { value: 'http://new:11434' } });
    expect(reload).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const select = within(card.getByLabelText('draft-provider text model'));
    expect(await select.findByRole('option', { name: /fresh-model/ })).toBeInTheDocument();
    await act(async () => finish());
    expect(select.queryByRole('option', { name: /obsolete-model/ })).toBeNull();
    expect(reload).toBeEnabled();
    fireEvent.change(card.getByLabelText('Name'), { target: { value: 'renamed' } });
    fireEvent.click(reload);
    expect(ollamaModelsMock).toHaveBeenLastCalledWith('draft-provider');
    await waitFor(() => expect(reload).toBeEnabled());
    fireEvent.change(card.getByLabelText('Base URL'), { target: { value: 'http://third:11434' } });
    expect(reload).toBeDisabled();
    expect(card.getByText('Save the connection to refresh its model list.')).toBeVisible();
    expect(select.queryByRole('option', { name: /fresh-model/ })).toBeNull();
    fireEvent.change(card.getByLabelText('Base URL'), { target: { value: 'http://new:11434' } });
    expect(select.getByRole('option', { name: /fresh-model/ })).toBeVisible();
    ollamaModelsMock.mockReset();
  });

  it('restarts an unaffected in-flight model load when another provider is removed', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers[0].kind = 'ollama';
    apiState.savedSettings = fixture;
    let resolveInitialLoad!: (value: { provider: string; models: [] }) => void;
    const initialLoad = new Promise<{ provider: string; models: [] }>((resolve) => {
      resolveInitialLoad = resolve;
    });
    ollamaModelsMock.mockReturnValueOnce(initialLoad);
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const loadingProvider = await screen.findByRole('group', { name: 'draft-provider' });
    await waitFor(() =>
      expect(
        within(loadingProvider).getAllByRole('button', {
          name: 'Reload installed Ollama models'
        })[0]
      ).toBeDisabled()
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }));
    const removable = screen.getByRole('group', { name: /^provider-\d+$/ });
    fireEvent.click(within(removable).getByRole('button', { name: 'Remove Provider' }));
    await answerRemoveDialog('Remove Provider');

    await waitFor(() => expect(ollamaModelsMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        within(loadingProvider).getAllByRole('button', {
          name: 'Reload installed Ollama models'
        })[0]
      ).toBeEnabled()
    );
    resolveInitialLoad({ provider: 'draft-provider', models: [] });
  });

  it('recognizes a case-renamed cloud preset without injecting an unfixable duplicate', async () => {
    const fixture = settingsFixture();
    fixture.ai.providers.push({
      ...fixture.ai.providers[0],
      name: ' OLLAMA-CLOUD ',
      kind: 'ollama',
      base_url: 'https://ollama.com',
      secret_id: null,
      enabled: false
    });
    apiState.savedSettings = fixture;
    const { SettingsPage } = await import('./SettingsPage');
    render(
      <I18nProvider>
        <SettingsPage setError={() => undefined} />
      </I18nProvider>
    );

    const matchingCards = await screen.findAllByRole('group', { name: /ollama-cloud/i });
    expect(matchingCards).toHaveLength(1);
    expect(within(matchingCards[0]).getByRole('textbox', { name: 'Name' })).toBeDisabled();
    expect(
      within(matchingCards[0]).queryByRole('button', { name: 'Remove Provider' })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
