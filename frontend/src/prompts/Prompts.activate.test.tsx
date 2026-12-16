import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { I18nProvider } from '../i18n/I18nProvider';
import type { Prompt } from '../api/client';

// Two OCR prompt versions: v2 is active, v1 is the older draft the operator
// edits in the test. `activatePrompt` flips the active flag so the follow-up
// `load()` returns fresh array identities with changed content — exactly the
// reload that used to wipe unsaved editor state (#314).
let prompts: Prompt[];

expect.extend(toHaveNoViolations);

function seedPrompts() {
  prompts = [
    {
      id: 'p1',
      stage: 'ocr',
      name: 'default',
      version: 1,
      content: 'original v1 content',
      active: false,
      created_at: '2026-06-01T00:00:00Z'
    },
    {
      id: 'p2',
      stage: 'ocr',
      name: 'default',
      version: 2,
      content: 'original v2 content',
      active: true,
      created_at: '2026-06-02T00:00:00Z'
    }
  ];
}

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      prompts: vi.fn(async () => ({ items: prompts.map((prompt) => ({ ...prompt })) })),
      promptUsage: vi.fn(async () => ({ items: [] })),
      promptExperiments: vi.fn(async () => ({ items: [] })),
      createPrompt: vi.fn(),
      activatePrompt: vi.fn(async (id: string) => {
        prompts = prompts.map((prompt) => ({ ...prompt, active: prompt.id === id }));
        return {};
      })
    }
  };
});

describe('<Prompts> activate keeps unsaved edits', () => {
  beforeEach(() => {
    cleanup();
    seedPrompts();
  });

  it('opens the active version after retrying a failed load without offering a blank draft', async () => {
    const { Prompts } = await import('./Prompts');
    const { api } = await import('../api/client');
    vi.mocked(api.prompts).mockRejectedValueOnce(new Error('offline'));
    render(
      <I18nProvider>
        <Prompts setError={() => undefined} />
      </I18nProvider>
    );
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Could not load prompts');
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('original v2 content')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('p2');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not discard a dirty editor when "Activate Selected" reloads (#314)', async () => {
    const { Prompts } = await import('./Prompts');
    render(
      <I18nProvider>
        <Prompts setError={() => undefined} />
      </I18nProvider>
    );

    // Wait for load(): the version dropdown (labelled "Version") starts on
    // the active prompt (v2). The compare dropdown renders earlier in the
    // loading state, so query by accessible name, not by order.
    const versionSelect = (await screen.findByRole('combobox', {
      name: 'Version'
    })) as HTMLSelectElement;
    await waitFor(() => expect(versionSelect.value).toBe('p2'));

    // Select the inactive v1 and edit its content -> editor is dirty.
    fireEvent.change(versionSelect, { target: { value: 'p1' } });
    const contentField = screen.getAllByRole('textbox').find(
      (el) => el.tagName === 'TEXTAREA' && (el as HTMLTextAreaElement).value === 'original v1 content'
    ) as HTMLTextAreaElement;
    expect(contentField).toBeDefined();
    fireEvent.change(contentField, { target: { value: 'edited draft content' } });
    expect(screen.getByText('unsaved edits')).toBeInTheDocument();

    // Activate the selected (still dirty) prompt; the background reload must
    // not reset the editor back to the stored content. Completion signal: the
    // reloaded items mark v1 active, which the version dropdown reflects in
    // its (localized) option label. The button also disables while the
    // request is in flight, so it cannot serve as the reload signal.
    fireEvent.click(screen.getByRole('button', { name: /Activate Selected/i }));
    // #417: activation is confirmed with the exact version first.
    const dialog = await screen.findByRole('alertdialog', { name: 'Activate prompt version?' });
    expect(dialog).toHaveTextContent('default v1');
    expect(dialog).toHaveTextContent('Unsaved edits will stay in the editor.');
    fireEvent.click(within(dialog).getByRole('button', { name: /Activate Selected/i }));
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'default v1 (active)' })).toBeInTheDocument();
    });
    expect(versionSelect.value).toBe('p1');
    expect(contentField.value).toBe('edited draft content');
    expect(screen.getByText('unsaved edits')).toBeInTheDocument();
  });

  it('saves a metadata variant in its own experiment group and locks the draft while saving', async () => {
    const { api } = await import('../api/client');
    const { Prompts } = await import('./Prompts');
    prompts.push({ ...prompts[1], id: 'meta-a', stage: 'metadata', experiment_group: 'A', content: 'Metadata A' });
    let finish!: (result: { id: string }) => void;
    vi.mocked(api.createPrompt).mockImplementationOnce(() => new Promise<{ id: string }>((resolve) => {
      finish = resolve;
    }));
    render(
      <I18nProvider>
        <Prompts setError={() => undefined} />
      </I18nProvider>
    );
    await screen.findByDisplayValue('original v2 content');
    const stages = screen.getByRole('complementary', { name: 'Prompt stages' });
    fireEvent.click(within(stages).getByRole('button', { name: /^Metadata/ }));
    const editor = await screen.findByDisplayValue('Metadata A');
    const versions = screen.getByRole('combobox', { name: 'Version' });
    expect(within(versions).getByRole('option', { name: 'default v2 [A] (active)' })).toBeInTheDocument();
    fireEvent.change(editor, { target: { value: 'Edited A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save New Version' }));
    expect(api.createPrompt).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'metadata', experiment_group: 'A', content: 'Edited A', activate: true
    }));
    expect(editor).toBeDisabled();
    expect(versions).toBeDisabled();
    prompts[2] = { ...prompts[2], active: false };
    prompts.push({ ...prompts[2], id: 'new-a', version: 3, active: true, content: 'Edited A' });
    finish({ id: 'new-a' });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('new-a'));
    expect(screen.getByRole('textbox', { name: 'Prompt content' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Prompt content' })).toHaveValue('Edited A');
    expect(within(stages).getByRole('button', { name: /^Metadata/ })).toHaveTextContent('default v3 [A]');
  });

  it('keeps the server-confirmed version if refreshing the list fails and preserves the next draft on retry', async () => {
    const { api } = await import('../api/client');
    const { Prompts } = await import('./Prompts');
    render(<I18nProvider><Prompts setError={() => undefined} /></I18nProvider>);
    const editor = await screen.findByDisplayValue('original v2 content');
    const saved = { ...prompts[1], id: 'p3', version: 3, active: false, content: 'revision 3' };
    vi.mocked(api.createPrompt).mockResolvedValueOnce({ id: saved.id, prompt: saved });
    vi.mocked(api.prompts).mockRejectedValueOnce(new Error('offline'));
    fireEvent.change(editor, { target: { value: saved.content } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Activate after save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save New Version' }));
    await screen.findByText('Could not load prompts');
    expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('p3');
    expect(screen.getByText('Saved default v3.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save New Version' })).toBeDisabled();
    expect(screen.queryByText('unsaved edits')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Activate after save' })).not.toBeChecked();
    const options = within(screen.getByRole('combobox', { name: 'Version' }));
    expect(options.getByRole('option', { name: 'default v2 (active)' })).toBeInTheDocument();
    prompts.push(saved);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt content' }), { target: { value: 'revision 4 draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Could not load prompts')).toBeNull());
    expect(await screen.findByRole('textbox', { name: 'Prompt content' })).toHaveValue('revision 4 draft');
    expect(screen.getByText('unsaved edits')).toBeInTheDocument();
  });

  it('does not activate when the confirmation is cancelled (#417)', async () => {
    const { api } = await import('../api/client');
    const { Prompts } = await import('./Prompts');
    vi.mocked(api.activatePrompt).mockClear();
    render(
      <I18nProvider>
        <Prompts setError={() => undefined} />
      </I18nProvider>
    );
    const versionSelect = (await screen.findByRole('combobox', { name: 'Version' })) as HTMLSelectElement;
    await waitFor(() => expect(versionSelect.value).toBe('p2'));
    fireEvent.change(versionSelect, { target: { value: 'p1' } });
    await waitFor(() => expect(versionSelect.value).toBe('p1'));

    fireEvent.click(screen.getByRole('button', { name: /Activate Selected/i }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Activate prompt version?' });
    expect(await axe(dialog)).toHaveNoViolations();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.activatePrompt).not.toHaveBeenCalled();
  });
});
