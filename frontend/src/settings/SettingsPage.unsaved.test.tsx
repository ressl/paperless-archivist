import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { useState } from 'react';
import { api, type RuntimeSettings } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { UnsavedChangesProvider, useNavigationGuard } from '../lib/unsavedChanges';

expect.extend(toHaveNoViolations);

function settingsFixture(): RuntimeSettings {
  return {
    paperless: {
      base_url: 'http://localhost:8000',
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
      default_provider: 'ollama',
      ollama_base_url: 'http://localhost:11434',
      default_text_model: 'llama3',
      default_vision_model: 'llava',
      stage_models: [],
      // One enabled provider matching default_provider keeps provider
      // validation green, so Save is enabled.
      providers: [
        {
          name: 'ollama',
          kind: 'ollama',
          base_url: 'http://localhost:11434',
          default_text_model: 'llama3',
          default_vision_model: 'llava',
          cost_per_1m_input_tokens_usd: null,
          cost_per_1m_output_tokens_usd: null,
          secret_id: null,
          enabled: true,
          tuning: {}
        }
      ],
      external_provider_warning_acknowledged: true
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
      settings: vi.fn(async () => settingsFixture()),
      workflowPreview: vi.fn(async () => ({
        mode: 'manual_review', revision: 'a', dry_run: false, paused: false, eligible_reviews: 7, eligible_documents: 5
      })),
      ollamaModels: vi.fn(async () => ({ provider: 'ollama', models: [] })),
      saveSettings: vi.fn(async (settings: RuntimeSettings) => settings)
    }
  };
});

// Minimal stand-in for App's tab switch: the same hook-in point App.tsx uses.
async function renderWithNavigation() {
  const { SettingsPage } = await import('./SettingsPage');
  function Harness() {
    const [page, setPage] = useState<'settings' | 'other'>('settings');
    const requestNavigation = useNavigationGuard();
    return (
      <>
        <button type="button" onClick={() => requestNavigation(() => setPage('other'))}>
          Go elsewhere
        </button>
        {page === 'settings' ? <SettingsPage setError={() => undefined} /> : <p>Other page</p>}
      </>
    );
  }
  render(
    <I18nProvider>
      <UnsavedChangesProvider>
        <Harness />
      </UnsavedChangesProvider>
    </I18nProvider>
  );
  const paperless = await screen.findByRole('group', { name: 'Paperless' });
  const baseUrl = within(paperless).getByRole('textbox', { name: /^Base URL/ });
  return { baseUrl };
}

function dispatchBeforeUnload() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('<SettingsPage> unsaved-changes guard (#423)', () => {
  beforeEach(() => {
    cleanup();
    vi.mocked(api.saveSettings).mockClear();
    vi.mocked(api.workflowPreview).mockClear();
  });

  it('adds an unmapped field by ID with the exact synced name and preserves its draft', async () => {
    vi.mocked(api.paperlessCustomFields).mockResolvedValueOnce({
      items: [{ id: 1, name: 'Total' }, { id: 2, name: 'VAT' }, { id: 43, name: 'Référence | ID' }],
      truncated: false
    });
    const settings = settingsFixture();
    settings.fields.mappings = [{ field_name: 'total', enabled: false, aliases: [], instructions: null }];
    vi.mocked(api.settings).mockResolvedValueOnce(settings);
    await renderWithNavigation();
    const picker = await screen.findByRole('combobox', { name: 'Add a synced Paperless field' });
    expect(dispatchBeforeUnload()).toBe(false);
    fireEvent.change(screen.getByLabelText('Paste new mappings'), { target: { value: 'VAT | enabled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add a mapping' }));
    fireEvent.change(screen.getByLabelText('Extraction instructions'), { target: { value: 'Keep leading zeros.' } });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    const options = screen.getByRole('listbox', { name: 'Add a synced Paperless field' });
    expect(within(options).getAllByRole('option')).toHaveLength(1);
    fireEvent.change(picker, { target: { value: '43' } });
    fireEvent.keyDown(picker, { key: 'Enter' });
    const name = screen.getByLabelText('Paperless field name');
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(name).toHaveValue('Référence | ID');
    expect(screen.getByText('All synced fields have mappings.')).toBeInTheDocument();
    expect(screen.queryByText(/No match in the last sync/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].fields?.mappings).toEqual([
      ...settings.fields.mappings,
      { field_name: 'Référence | ID', enabled: true, aliases: [], instructions: 'Keep leading zeros.' },
      { field_name: 'VAT', enabled: true, aliases: [], instructions: null }
    ]);
  });

  it('keeps a manual field name during catalog errors and offers an explicit correction on retry', async () => {
    vi.mocked(api.paperlessCustomFields)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [{ id: 7, name: 'Betrag' }], truncated: false });
    await renderWithNavigation();
    await screen.findByText(/Could not load field names/);
    fireEvent.click(screen.getByRole('button', { name: 'Add a mapping' }));
    const name = screen.getByLabelText('Paperless field name');
    fireEvent.change(name, { target: { value: 'betrag ' } });
    expect(screen.queryByText(/No match in the last sync/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const fix = await screen.findByRole('button', { name: 'Use “Betrag”' });
    expect(name).toHaveValue('betrag ');
    expect(name).toHaveAccessibleDescription(/No match in the last sync/);
    fireEvent.click(fix);
    expect(name).toHaveValue('Betrag');
    expect(screen.queryByText(/No match in the last sync/)).toBeNull();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('allows manually named fields outside a truncated list without marking them as missing', async () => {
    vi.mocked(api.paperlessCustomFields).mockResolvedValueOnce({
      items: [{ id: 1, name: 'First' }], truncated: true
    });
    await renderWithNavigation();
    await screen.findByText(/Only some fields are shown/);
    fireEvent.click(screen.getByRole('button', { name: 'Add a mapping' }));
    fireEvent.change(screen.getByLabelText('Paperless field name'), { target: { value: 'Unlisted' } });
    expect(screen.queryByText(/No match in the last sync/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].fields?.mappings?.[0].field_name).toBe('Unlisted');
  });

  it('preserves separators, disabled mappings and multiline instructions through an unrelated edit', async () => {
    const settings = settingsFixture();
    settings.fields.mappings = [{
      field_name: 'Betrag | Total', enabled: false, aliases: ['A; B', 'X | Name'], instructions: 'Invoice\nUse only the total'
    }];
    vi.mocked(api.settings).mockResolvedValueOnce(settings);
    await renderWithNavigation();
    fireEvent.click(screen.getByRole('button', { name: /Betrag \| Total/ }));
    const input = screen.getByLabelText('Paperless field name');
    input.focus();
    fireEvent.blur(input);
    expect(screen.getByLabelText('Allow AI extraction')).not.toBeChecked();
    expect(screen.getByLabelText('Alias 1')).toHaveValue('A; B');
    expect(screen.getByLabelText('Alias 2')).toHaveValue('X | Name');
    expect(screen.getByLabelText('Extraction instructions')).toHaveValue('Invoice\nUse only the total');
    expect(dispatchBeforeUnload()).toBe(false);
    fireEvent.change(screen.getByLabelText('Hourly document limit'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].fields?.mappings).toEqual(settings.fields.mappings);
  });

  it('guards a pending paste and appends it exactly once on Save without blurring', async () => {
    await renderWithNavigation();
    const box = screen.getByLabelText('Paste new mappings');
    box.focus();
    fireEvent.change(box, { target: { value: 'Betrag | disabled | Summe; Amount | CHF | EUR' } });
    expect(dispatchBeforeUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].fields?.mappings).toEqual([
      { field_name: 'Betrag', enabled: false, aliases: ['Summe', 'Amount'], instructions: 'CHF | EUR' }
    ]);
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));
    expect(box).toHaveValue('');
  });

  it('prevents saving partial imports or unnamed mappings even from a different settings group', async () => {
    await renderWithNavigation();
    const box = screen.getByLabelText('Paste new mappings');
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.change(box, { target: { value: 'Number | enabled\nBetrag | disable' } });
    expect(box).toBeInvalid();
    expect(box).toHaveAccessibleDescription(/Line 2/);
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'System' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review mappings' }));
    await waitFor(() => expect(box).toHaveFocus());
    fireEvent.change(box, { target: { value: 'Number | enabled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add mappings (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a mapping' }));
    const name = await screen.findByLabelText('Paperless field name');
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toBeInvalid();
    expect(save).toBeDisabled();
    fireEvent.change(name, { target: { value: 'NUMBER' } });
    expect(name).toHaveAccessibleDescription(/already has a mapping/);
    fireEvent.change(name, { target: { value: 'Betrag | Total' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add alias' }));
    fireEvent.change(screen.getByLabelText('Alias 1'), { target: { value: 'A; B | C' } });
    fireEvent.change(screen.getByLabelText('Extraction instructions'), { target: { value: 'Only\nCHF' } });
    expect(save).toBeEnabled();
    expect(api.saveSettings).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].fields?.mappings).toEqual([
      { field_name: 'Number', enabled: true, aliases: [], instructions: null },
      { field_name: 'Betrag | Total', enabled: true, aliases: ['A; B | C'], instructions: 'Only\nCHF' }
    ]);
  });

  it('does not silently turn an invalid limit into unlimited or save it from another group', async () => {
    const settings = settingsFixture();
    settings.workflow.hourly_document_limit = 10;
    vi.mocked(api.settings).mockResolvedValueOnce(settings);
    await renderWithNavigation();
    const hourly = screen.getByLabelText('Hourly document limit');
    const save = screen.getByRole('button', { name: 'Save' });
    for (const value of ['0', '-4', '2.5', '100001', '2e2', '   ']) {
      fireEvent.change(hourly, { target: { value } });
      fireEvent.blur(hourly);
      expect(hourly).toHaveDisplayValue(value);
      expect(hourly).toBeInvalid();
      expect(hourly).toHaveAccessibleDescription(/100,000/);
      expect(save).toBeDisabled();
    }
    expect(dispatchBeforeUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check document limits' }));
    await waitFor(() => expect(hourly).toHaveFocus());
    expect(api.saveSettings).not.toHaveBeenCalled();
    fireEvent.change(hourly, { target: { value: '10' } });
    expect(hourly).toBeValid();
    expect(dispatchBeforeUnload()).toBe(false);
    fireEvent.change(hourly, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Daily document limit'), { target: { value: '100000' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0]).toMatchObject({
      workflow: { hourly_document_limit: null, daily_document_limit: 100000 }
    });
  });

  it('explains effective provider limits including an explicit zero', async () => {
    const settings = settingsFixture();
    settings.ai.providers[0].tuning.hourly_document_limit = 0;
    settings.ai.providers[0].tuning.daily_document_limit = 200;
    vi.mocked(api.settings).mockResolvedValueOnce(settings);
    await renderWithNavigation();
    expect(screen.getByLabelText('Hourly document limit')).toHaveAccessibleDescription(/ollama.+0/);
    expect(screen.getByLabelText('Daily document limit')).toHaveAccessibleDescription(/ollama.+200/);
  });

  it('guards an unblurred numeric edit and clears the warning after returning to its original value', async () => {
    await renderWithNavigation();
    const overlap = screen.getByLabelText('Delta overlap minutes');
    overlap.focus();
    fireEvent.change(overlap, { target: { value: '17' } });
    expect(dispatchBeforeUnload()).toBe(true);
    fireEvent.change(overlap, { target: { value: '5' } });
    expect(dispatchBeforeUnload()).toBe(false);
    fireEvent.change(overlap, { target: { value: '17' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0]).toMatchObject({
      paperless: { delta_sync_overlap_minutes: 17 }
    });
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));
  });

  it('guards a tag-list draft and saves the trimmed values even without a blur event', async () => {
    await renderWithNavigation();
    const tags = screen.getByLabelText('Include tags');
    tags.focus();
    fireEvent.change(tags, { target: { value: 'Invoices,   Tax,' } });
    expect(dispatchBeforeUnload()).toBe(true);
    expect(tags).toHaveValue('Invoices,   Tax,');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0]).toMatchObject({
      workflow: { rules: { include_tags: ['Invoices', 'Tax'] } }
    });
    expect(tags).toHaveValue('Invoices, Tax');
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));
  });

  it('previews the proposed workflow steps before changing an active full autopilot', async () => {
    const settings = settingsFixture();
    settings.workflow.mode = 'full_auto';
    settings.workflow.enabled_stages = ['metadata'];
    settings.revision = 'a';
    vi.mocked(api.settings).mockResolvedValueOnce(settings);
    await renderWithNavigation();
    const steps = within(screen.getByRole('group', { name: 'Workflow steps' }));
    const ocr = steps.getByRole('checkbox', { name: 'OCR' });
    const metadata = steps.getByRole('checkbox', { name: 'Metadata' });
    expect(ocr).not.toBeChecked();
    expect(metadata).toBeChecked();
    fireEvent.click(metadata);
    expect(steps.getByRole('status')).toHaveTextContent('No workflow steps are enabled.');
    expect(screen.queryByText('Archivist selects documents and applies validated changes automatically.')).not.toBeInTheDocument();
    fireEvent.click(ocr);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    await dialog.findByText('Eligible suggestions');
    expect(api.workflowPreview).toHaveBeenCalledWith(expect.objectContaining({ stages: ['ocr'] }));
    expect(api.saveSettings).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0].workflow?.enabled_stages).toEqual(['ocr']);
    expect(ocr).toBeChecked();
    expect(metadata).not.toBeChecked();
  });

  it('preserves the draft on cancel and asks before enabling automatic writes from dry-run', async () => {
    const settings = settingsFixture();
    settings.workflow.mode = 'full_auto';
    settings.workflow.dry_run = true;
    settings.revision = 'a';
    vi.mocked(api.settings).mockResolvedValueOnce(settings);
    await renderWithNavigation();
    const dryRun = screen.getByRole('checkbox', { name: 'Dry-run full auto' });
    fireEvent.click(dryRun);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Save full autopilot settings?' });
    expect(await within(dialog).findByText('Eligible suggestions')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Documents affected5');
    expect(dialog).toHaveTextContent(/including those from dry runs/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.saveSettings).not.toHaveBeenCalled();
    expect(dryRun).not.toBeChecked();
    expect(dispatchBeforeUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const confirm = within(await screen.findByRole('alertdialog'));
    await confirm.findByText('Eligible suggestions');
    fireEvent.click(confirm.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveSettings).mock.calls[0][0]).toMatchObject({ workflow: { dry_run: false } });
  });

  it('never attributes saved archive counts to a new archive', async () => {
    const { baseUrl } = await renderWithNavigation();
    fireEvent.change(baseUrl, { target: { value: 'https://second.example.test/' } });
    fireEvent.change(screen.getByRole('combobox', { name: /^Mode$/ }), { target: { value: 'full_auto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/switching archives/);
    expect(api.workflowPreview).not.toHaveBeenCalled();
    expect(api.saveSettings).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(baseUrl).toHaveValue('https://second.example.test/');
  });

  it('offers a retry after a failed load and only shows the form with loaded settings', async () => {
    const { SettingsPage } = await import('./SettingsPage');
    vi.mocked(api.settings).mockRejectedValueOnce(new Error('offline'));
    render(
      <I18nProvider>
        <UnsavedChangesProvider>
          <SettingsPage setError={() => undefined} />
        </UnsavedChangesProvider>
      </I18nProvider>
    );
    const error = await screen.findByRole('alert');
    expect(screen.queryByRole('group', { name: 'Paperless' })).toBeNull();
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    const paperless = await screen.findByRole('group', { name: 'Paperless' });
    expect(within(paperless).getByRole('textbox', { name: /^Base URL/ })).toHaveValue('http://localhost:8000');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dispatchBeforeUnload()).toBe(false);
  });

  it('keeps unsaved edits and the navigation guard when changing categories', async () => {
    const { baseUrl } = await renderWithNavigation();
    const edited = 'https://edited.example.test';
    fireEvent.change(baseUrl, { target: { value: edited } });
    const models = screen.getByRole('button', { name: 'AI & models' });
    fireEvent.click(models);
    expect(models).toHaveAttribute('aria-pressed', 'true');
    expect(baseUrl).not.toBeVisible();
    expect(dispatchBeforeUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(baseUrl).toBeVisible();
    expect(baseUrl).toHaveValue(edited);
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('navigates away immediately when nothing changed', async () => {
    await renderWithNavigation();
    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(dispatchBeforeUnload()).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
    expect(await screen.findByText('Other page')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('shows a dirty indicator in the sticky save bar and asks before leaving', async () => {
    const { baseUrl } = await renderWithNavigation();
    fireEvent.change(baseUrl, { target: { value: 'http://paperless.example.test' } });

    const saveBar = screen.getByRole('region', { name: 'Save settings' });
    expect(within(saveBar).getByText('Unsaved changes')).toBeInTheDocument();
    expect(within(saveBar).getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(dispatchBeforeUnload()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave with unsaved changes?' });
    expect(await axe(dialog)).toHaveNoViolations();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stay on page' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Other page')).not.toBeInTheDocument();
    expect(baseUrl).toHaveValue('http://paperless.example.test');

    fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard and leave' })
    );
    expect(await screen.findByText('Other page')).toBeInTheDocument();
    expect(dispatchBeforeUnload()).toBe(false);
  });

  it('saves the active profile URL and blocks edits until that request completes', async () => {
    const saved = settingsFixture();
    saved.paperless.archive_profiles = [
      { name: 'DEFAULT', enabled: true, base_url: saved.paperless.base_url, token_secret_id: null }
    ];
    vi.mocked(api.settings).mockResolvedValueOnce(saved);
    let resolve!: (settings: RuntimeSettings) => void;
    vi.mocked(api.saveSettings).mockReturnValueOnce(new Promise<RuntimeSettings>((done) => { resolve = done; }));
    const { baseUrl } = await renderWithNavigation();
    const url = 'http://localhost:8000/new';
    fireEvent.change(baseUrl, { target: { value: url } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(baseUrl).toBeDisabled());
    const submitted = vi.mocked(api.saveSettings).mock.calls[0][0] as RuntimeSettings;
    expect(submitted.paperless.base_url).toBe(url);
    expect(submitted.paperless.archive_profiles[0].base_url).toBe(url);
    resolve(submitted);
    await waitFor(() => expect(baseUrl).toBeEnabled());
  });

  it('clears the dirty state after saving so navigation no longer asks', async () => {
    const { baseUrl } = await renderWithNavigation();
    fireEvent.change(baseUrl, { target: { value: 'http://paperless.example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
    expect(await screen.findByText('Other page')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});
