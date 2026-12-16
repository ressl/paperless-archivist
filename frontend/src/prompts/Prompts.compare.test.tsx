import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { I18nProvider } from '../i18n/I18nProvider';
import type { Prompt, PromptTestResponse } from '../api/client';

expect.extend(toHaveNoViolations);

// #446: provider/model selection in the test runner and side-by-side runs.

const prompts: Prompt[] = [
  {
    id: 'metadata-v2',
    stage: 'metadata',
    name: 'metadata-default',
    version: 2,
    content: 'Metadata prompt v2',
    active: true,
    created_at: '2026-07-18T00:00:00Z'
  },
  {
    id: 'metadata-v1',
    stage: 'metadata',
    name: 'metadata-default',
    version: 1,
    content: 'Metadata prompt v1',
    active: false,
    created_at: '2026-07-17T00:00:00Z'
  }
];

function response(title: string, model: string): PromptTestResponse {
  return {
    provider: 'cloud',
    model,
    stage: 'metadata',
    raw_text: '{}',
    parsed: {
      suggestion: { title: { title, confidence: 0.9 } },
      diagnostics: {
        status: 'valid',
        decoded_fields: ['title'],
        null_fields: [],
        invalid_fields: [],
        unknown_field_count: 0
      }
    },
    validation_errors: [],
    warnings: [],
    duration_ms: 100
  };
}

const testPrompt = vi.fn(async (input: { content: string; model?: string }) =>
  response(input.content.endsWith('v1') ? 'Old title' : 'New title', input.model ?? 'default')
);

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      prompts: vi.fn(async () => ({ items: prompts.map((prompt) => ({ ...prompt })) })),
      promptUsage: vi.fn(async () => ({ items: [] })),
      promptExperiments: vi.fn(async () => ({ items: [] })),
      settings: vi.fn(async () => ({
        workflow: { enabled_stages: ['ocr', 'metadata'] },
        ai: {
          default_provider: 'ollama',
          default_text_model: 'global-model',
          stage_models: [{ stage: 'metadata', provider: 'cloud', model: 'metadata-model' }],
          providers: [
            { name: 'ollama', kind: 'ollama', enabled: true, default_text_model: 'qwen3:8b' },
            { name: 'cloud', kind: 'openai', enabled: true, default_text_model: 'gpt-large' },
            { name: 'off', kind: 'openai', enabled: false, default_text_model: 'x' },
            { name: 'mineru', kind: 'mineru', enabled: true, default_text_model: null }
          ]
        }
      })),
      testPrompt
    }
  };
});

async function renderMetadataPrompts() {
  const { Prompts } = await import('./Prompts');
  const view = render(
    <I18nProvider>
      <Prompts setError={() => undefined} />
    </I18nProvider>
  );
  fireEvent.click(
    within(await screen.findByRole('complementary', { name: 'Prompt stages' })).getByRole('button', {
      name: /^Metadata/
    })
  );
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue('Metadata prompt v2')
  );
  return view;
}

describe('<Prompts> provider selection and version comparison', () => {
  beforeEach(() => {
    cleanup();
    testPrompt.mockClear();
    window.localStorage.clear();
    window.localStorage.setItem('paperless-archivist.ui-locale', 'en');
  });

  it('offers enabled text providers and sends the chosen provider and model', async () => {
    await renderMetadataPrompts();
    const provider = screen.getByRole('combobox', { name: 'Provider' }) as HTMLSelectElement;
    await waitFor(() => expect(within(provider).getByRole('option', { name: 'cloud' })).toBeInTheDocument());
    expect(within(provider).queryByRole('option', { name: 'off' })).toBeNull();
    expect(within(provider).queryByRole('option', { name: 'mineru' })).toBeNull();
    fireEvent.change(provider, { target: { value: 'cloud' } });
    const model = screen.getByRole('textbox', { name: 'Model' });
    expect(model).toHaveAttribute('placeholder', 'gpt-large');
    fireEvent.change(model, { target: { value: 'gpt-x' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Test sample text' }), { target: { value: 'Invoice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test Current Editor' }));
    await waitFor(() =>
      expect(testPrompt).toHaveBeenCalledWith({
        stage: 'metadata',
        content: 'Metadata prompt v2',
        sample_text: 'Invoice',
        paperless_document_id: null,
        provider_name: 'cloud',
        model: 'gpt-x'
      })
    );
  });

  it('discards stale comparison replies after switching input', async () => {
    await renderMetadataPrompts();
    fireEvent.change(screen.getByRole('textbox', { name: 'Test sample text' }), { target: { value: 'original' } });
    let resolve!: (result: PromptTestResponse) => void;
    testPrompt.mockReturnValueOnce(new Promise<PromptTestResponse>((done) => { resolve = done; }));
    fireEvent.click(await screen.findByRole('button', { name: 'Test both versions' }));
    await waitFor(() => expect(testPrompt).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('textbox', { name: 'Test sample text' }), { target: { value: 'different' } });
    resolve(response('stale', 'model'));
    await screen.findByRole('button', { name: 'Test both versions' });
    expect(testPrompt).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('region', { name: 'Side-by-side results' })).toBeNull();
  });

  it('shows removed and added lines together with keyboard-accessible full texts', async () => {
    await renderMetadataPrompts();
    const diff = await screen.findByRole('region', { name: 'Changes' });
    expect(diff).toHaveAttribute('tabindex', '0');
    expect(diff.querySelector('.removed code')).toHaveTextContent('Metadata prompt v1');
    expect(diff.querySelector('.added code')).toHaveTextContent('Metadata prompt v2');
    fireEvent.click(screen.getByRole('button', { name: 'Full texts' }));
    expect(screen.getByRole('region', { name: 'metadata-default v1' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('region', { name: 'Current editor' })).toHaveTextContent('Metadata prompt v2');
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt content' }), { target: { value: 'Metadata prompt v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
    expect(screen.getByText('No lines have changed.')).toBeVisible();
  });

  it('keeps validation details and raw replies visible on request without reporting invalid output as identical', async () => {
    const failed = { ...response('same', 'm'), validation_errors: ['Invalid date'], raw_text: 'first raw' };
    testPrompt.mockResolvedValueOnce(failed).mockResolvedValueOnce({
      ...response('same', 'm'), warnings: ['Missing optional field']
    });
    await renderMetadataPrompts();
    fireEvent.change(screen.getByRole('textbox', { name: 'Test sample text' }), { target: { value: 'input' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test both versions' }));
    const results = within(await screen.findByRole('region', { name: 'Side-by-side results' }));
    expect(results.getByText('Invalid date')).toBeVisible();
    expect(results.getByText('Missing optional field')).toBeVisible();
    expect(results.queryByText('Both versions produced the same parsed output.')).toBeNull();
    expect(results.queryByRole('table')).toBeNull();
    fireEvent.click(results.getAllByText('Raw model response')[0]);
    const raw = results.getByRole('region', { name: 'metadata-default v1 · Raw model response' });
    expect(raw).toHaveAttribute('tabindex', '0');
    expect(raw).toHaveTextContent('first raw');
  });

  it('runs two versions against the same input and shows a field diff', async () => {
    const { container } = await renderMetadataPrompts();
    const compare = screen.getByRole('combobox', { name: 'Compare against' }) as HTMLSelectElement;
    await waitFor(() => expect(compare.value).toBe('metadata-v1'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Test document ID' }), { target: { value: '42' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Model' }), { target: { value: 'qwen3:14b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test both versions' }));

    const results = await screen.findByRole('region', { name: 'Side-by-side results' });
    expect(testPrompt).toHaveBeenCalledTimes(2);
    const [first, second] = testPrompt.mock.calls.map(([input]) => input);
    expect(first).toMatchObject({ content: 'Metadata prompt v1', paperless_document_id: 42, model: 'qwen3:14b' });
    expect(second).toMatchObject({ content: 'Metadata prompt v2', paperless_document_id: 42, model: 'qwen3:14b' });
    const table = within(results).getByRole('table', { name: '1 field(s) differ' });
    const row = within(table).getByRole('row', { name: /suggestion\.title\.title/ });
    expect(row).toHaveTextContent('"Old title"');
    expect(row).toHaveTextContent('"New title"');
    const axeResults = await axe(container, {
      rules: { region: { enabled: false }, 'color-contrast': { enabled: false } }
    });
    expect(axeResults).toHaveNoViolations();
  });

  it('reports the actual excerpt size for a Paperless sample and previews the pasted text limit', async () => {
    testPrompt.mockResolvedValueOnce({ ...response('sample', 'm'), excerpt_chars: 16_000, excerpt_truncated: true });
    await renderMetadataPrompts();
    fireEvent.change(screen.getByRole('textbox', { name: 'Test document ID' }), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test Current Editor' }));
    expect(await screen.findByText(/first 16,000 characters/)).toBeInTheDocument();
    const input = screen.getByRole('textbox', { name: 'Test sample text' });
    fireEvent.change(input, { target: { value: 'a'.repeat(16_000) } });
    expect(screen.queryByText(/first 16,000 characters/)).toBeNull();
    fireEvent.change(input, { target: { value: 'a'.repeat(16_001) } });
    expect(screen.getByText(/first 16,000 characters/)).toBeVisible();
  });

  it('reports identical outputs and a failed side without a diff table', async () => {
    testPrompt.mockImplementationOnce(async () => response('Same', 'm')).mockImplementationOnce(async () => response('Same', 'm'));
    await renderMetadataPrompts();
    fireEvent.change(screen.getByRole('textbox', { name: 'Test sample text' }), { target: { value: 'input' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Test both versions' }));
    expect(await screen.findByText('Both versions produced the same parsed output.')).toBeInTheDocument();

    testPrompt.mockImplementationOnce(async () => {
      throw new Error('provider down');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Test both versions' }));
    expect(await screen.findByText(/Test failed:/)).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: /differ/ })).toBeNull();
  });

  it('previews the effective model and keeps text precedence and positive document IDs explicit', async () => {
    await renderMetadataPrompts();
    const run = screen.getByRole('button', { name: 'Test Current Editor' });
    const both = screen.getByRole('button', { name: 'Test both versions' });
    const model = screen.getByRole('textbox', { name: 'Model' });
    const document = screen.getByRole('textbox', { name: 'Test document ID' });
    expect(run).toBeDisabled();
    expect(both).toBeDisabled();
    expect(model).toHaveAttribute('placeholder', 'metadata-model');
    fireEvent.change(model, { target: { value: 'custom' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), { target: { value: 'ollama' } });
    expect(model).toHaveValue('');
    expect(model).toHaveAttribute('placeholder', 'global-model');
    for (const value of ['1e2', '0', '-2', '4.5', '2147483648', '0x2a']) {
      fireEvent.change(document, { target: { value } });
      expect(document).toHaveAttribute('aria-invalid', 'true');
      expect(run).toBeDisabled();
      expect(both).toBeDisabled();
    }
    fireEvent.change(document, { target: { value: '42' } });
    expect(run).toBeEnabled();
    expect(document).toHaveAccessibleDescription(/Paperless document #42/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Test sample text' }), { target: { value: '   sample  ' } });
    expect(document).toHaveAccessibleDescription(/pasted text/);
    fireEvent.click(run);
    await waitFor(() => expect(testPrompt).toHaveBeenCalledWith(expect.objectContaining({
      sample_text: 'sample', paperless_document_id: null, provider_name: 'ollama'
    })));
  });

  it('sends the first comparison key and reports a changed input without showing a misleading diff', async () => {
    const { ApiError } = await import('../api/client');
    testPrompt.mockResolvedValueOnce({ ...response('v1', 'm'), comparison_key: 'original' })
      .mockRejectedValueOnce(new ApiError('Conflict', 409));
    await renderMetadataPrompts();
    fireEvent.change(screen.getByRole('textbox', { name: 'Test document ID' }), { target: { value: '034' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test both versions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/input or configuration changed/);
    expect(testPrompt.mock.calls[0][0]).not.toHaveProperty('comparison_key');
    expect(testPrompt.mock.calls[1][0]).toMatchObject({ comparison_key: 'original', paperless_document_id: 34 });
    expect(screen.queryByRole('table', { name: /differ/ })).toBeNull();
  });
});
