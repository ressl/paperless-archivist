import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type InventoryItem, type InventoryQueryParams } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';

expect.extend(toHaveNoViolations);

const doc = (id: number, overrides: Partial<InventoryItem> = {}): InventoryItem => ({
  paperless_document_id: id,
  title: `Document ${id}`,
  current_tags: [],
  ocr_status: 'missing',
  metadata_status: 'missing',
  needs_review: false,
  complete: false,
  ...overrides
});

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      inventory: vi.fn(),
      triggerDocument: vi.fn(),
      bulkRerun: vi.fn(async (ids: number[]) => ({ queued: ids.length, created: ids.length, reused: 0 }))
    }
  };
});

const inventoryMock = vi.mocked(api.inventory);
type InventoryPage = Awaited<ReturnType<typeof api.inventory>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Two pages (doc 1 on page one, doc 2 via "Load more"); single-id lookups
// return a refreshed row with a queued OCR status.
function paginatedInventory(params: InventoryQueryParams = {}): Promise<InventoryPage> {
  if (params.id != null) {
    return Promise.resolve({ items: [doc(params.id, { ocr_status: 'queued' })], total: 1, offset: 0, limit: 1 });
  }
  if (params.offset === 1) return Promise.resolve({ items: [doc(2)], total: 2, offset: 1, limit: 500 });
  return Promise.resolve({ items: [doc(1)], total: 2, offset: 0, limit: 500 });
}

async function renderInventory() {
  const { Inventory } = await import('./Inventory');
  const setError = vi.fn();
  const view = render(
    <I18nProvider>
      <Inventory setError={setError} />
    </I18nProvider>
  );
  return { setError, ...view };
}

describe('<Inventory> row actions and states', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/inventory');
  });

  it.each([1, 3])('keeps the page boundary if the inventory total changes to %d', async (total) => {
    inventoryMock
      .mockResolvedValueOnce({ items: [doc(2)], total: 2, next_before_id: 2, offset: 0, limit: 500 })
      .mockResolvedValueOnce({ items: [doc(1)], total, next_before_id: null, offset: 0, limit: 500 });
    await renderInventory();
    const first = await screen.findByRole('checkbox', { name: 'Select document #2' });
    fireEvent.click(first);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('checkbox', { name: 'Select document #1' });
    expect(inventoryMock).toHaveBeenLastCalledWith(expect.objectContaining({ before_id: 2 }));
    expect(first).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getByText(/Inventory changed while loading/)).toBeInTheDocument();
  });

  it('ignores a repeated document on an older offset-based server', async () => {
    inventoryMock
      .mockResolvedValueOnce({ items: [doc(2)], total: 2, offset: 0, limit: 1 })
      .mockResolvedValueOnce({ items: [doc(2), doc(1)], total: 3, offset: 1, limit: 2 });
    await renderInventory();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select document #2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('checkbox', { name: 'Select document #1' });
    expect(screen.getAllByRole('checkbox', { name: 'Select document #2' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('keeps a queued row update when more rows arrive during the trigger', async () => {
    inventoryMock.mockImplementation(paginatedInventory);
    const trigger = deferred<{ run_id: string; created: boolean }>();
    vi.mocked(api.triggerDocument).mockReturnValueOnce(trigger.promise);
    await renderInventory();
    fireEvent.click(await screen.findByRole('button', { name: 'Trigger OCR for document #1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('checkbox', { name: 'Select document #2' });
    await act(async () => trigger.resolve({ run_id: 'run-1', created: true }));
    expect(inventoryMock).toHaveBeenLastCalledWith({ id: 1, offset: 0, limit: 1 });
    expect(screen.getByText('Queued document #1 for processing.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select document #2' })).toBeInTheDocument();
  });

  it('queues one run per double click, keeps loaded pages and patches the row (#426)', async () => {
    inventoryMock.mockImplementation(paginatedInventory);
    const trigger = deferred<{ run_id: string; created: boolean }>();
    vi.mocked(api.triggerDocument).mockReturnValue(trigger.promise);
    await renderInventory();
    await screen.findByRole('checkbox', { name: 'Select document #1' }, { timeout: 2_000 });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('checkbox', { name: 'Select document #2' });
    inventoryMock.mockClear();

    const ocrButton = screen.getByRole('button', { name: 'Trigger OCR for document #1' });
    fireEvent.click(ocrButton);
    fireEvent.click(ocrButton);
    expect(api.triggerDocument).toHaveBeenCalledTimes(1);
    expect(api.triggerDocument).toHaveBeenCalledWith(1, ['ocr'], undefined);
    expect(ocrButton).toBeDisabled();
    expect(ocrButton).toHaveAttribute('aria-busy', 'true');

    await act(async () => trigger.resolve({ run_id: 'run-1', created: true }));
    expect(await screen.findByText('Queued document #1 for processing.')).toBeInTheDocument();
    await waitFor(() => expect(ocrButton).toBeEnabled());

    // Only the affected row was re-fetched; both loaded pages are still shown.
    expect(inventoryMock).toHaveBeenCalledTimes(1);
    expect(inventoryMock).toHaveBeenCalledWith({ id: 1, offset: 0, limit: 1 });
    expect(screen.getByRole('checkbox', { name: 'Select document #2' })).toBeInTheDocument();
  });

  it('removes a selected row which no longer matches the filters after triggering OCR', async () => {
    window.history.replaceState(null, '', '/inventory?ocr_status=failed&q=Invoice');
    inventoryMock
      .mockResolvedValueOnce({ items: [doc(9, { ocr_status: 'failed' })], total: 1, offset: 0, limit: 500 })
      .mockResolvedValueOnce({ items: [], total: 0, offset: 0, limit: 1 });
    vi.mocked(api.triggerDocument).mockResolvedValueOnce({ run_id: 'inv-9', created: true });
    await renderInventory();
    const checkbox = await screen.findByRole('checkbox', { name: 'Select document #9' });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Trigger OCR for document #9' }));
    await screen.findByText('Queued document #9 for processing.');
    expect(inventoryMock).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 9, ocr_status: ['failed'], q: 'Invoice', limit: 1
    }));
    expect(checkbox).not.toBeInTheDocument();
    expect(screen.getByText('0 selected')).toBeInTheDocument();
    expect(screen.getByText('Showing 0 of 0 documents')).toBeInTheDocument();
  });

  it('distinguishes a queued run with an unsuccessful status refresh from a failed trigger', async () => {
    inventoryMock
      .mockResolvedValueOnce({ items: [doc(7)], total: 1, offset: 0, limit: 500 })
      .mockRejectedValueOnce(new Error('offline'));
    vi.mocked(api.triggerDocument).mockResolvedValueOnce({ run_id: 'inv-7', created: true });
    const { setError } = await renderInventory();
    fireEvent.click(await screen.findByRole('button', { name: 'Trigger OCR for document #7' }));
    await screen.findByText(/Queued document #7/);
    expect(screen.getByText(/Reload to see the latest status/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select document #7' })).toBeInTheDocument();
    expect(api.triggerDocument).toHaveBeenCalledTimes(1);
    expect(setError).not.toHaveBeenCalled();
  });

  it('refuses to combine pages from different workflow settings and reloads with a fresh selection', async () => {
    const first: InventoryPage = {
      items: [doc(2)], workflow_revision: 'one', enabled_stages: ['ocr'],
      total: 2, next_before_id: 2, offset: 0, limit: 500
    };
    inventoryMock
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, items: [doc(1)], workflow_revision: 'two', next_before_id: null })
      .mockResolvedValueOnce({ ...first, workflow_revision: 'two', enabled_stages: ['metadata'] });
    await renderInventory();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select document #2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const changed = await screen.findByRole('alert');
    expect(changed).toHaveTextContent(/Workflow settings changed/);
    expect(screen.queryByText('Document 1')).toBeNull();
    expect(screen.getByRole('button', { name: 'Trigger OCR for document #2' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    fireEvent.click(within(changed).getByRole('button'));
    expect(await screen.findByRole('button', { name: 'Trigger metadata for document #2' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Select document #2' })).not.toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['row', 'bulk'])('does not automatically replay a %s request after its revision expires', async (action) => {
    inventoryMock.mockResolvedValueOnce({
      items: [doc(1)], enabled_stages: ['ocr'], offset: 0, total: 1, limit: 500,
      workflow_revision: 'one', workflow_mode: 'full_auto', workflow_dry_run: false
    });
    const expired = new ApiError('conflict', 409);
    const { setError } = await renderInventory();
    if (action === 'row') {
      vi.mocked(api.triggerDocument).mockRejectedValueOnce(expired);
      fireEvent.click(await screen.findByRole('button', { name: 'Trigger OCR for document #1' }));
      expect(api.triggerDocument).toHaveBeenCalledExactlyOnceWith(1, ['ocr'], 'one');
    } else {
      vi.mocked(api.bulkRerun).mockRejectedValueOnce(expired);
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select document #1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Re-run selected' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/can update Paperless immediately/);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Re-run selected' }));
      await waitFor(() => expect(api.bulkRerun).toHaveBeenCalledExactlyOnceWith([1], ['ocr'], 'one'));
    }
    expect(await screen.findByRole('alert')).toHaveTextContent(/Workflow settings changed/);
    expect(screen.getByRole('button', { name: 'Trigger OCR for document #1' })).toBeDisabled();
    expect(setError).not.toHaveBeenCalledWith(expect.any(String));
    expect(inventoryMock).toHaveBeenCalledTimes(1);
  });

  it.each(['ocr', 'metadata'] as const)('re-runs only the enabled %s step and keeps explicit OCR available', async (stage) => {
    const page: InventoryPage = { items: [doc(1)], enabled_stages: [stage], workflow_revision: 'v1', offset: 0, total: 1, limit: 500 };
    inventoryMock.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    await renderInventory();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select document #1' }));
    expect(screen.getByRole('button', { name: 'Trigger OCR for document #1' })).toBeEnabled();
    const metadata = screen.queryByRole('button', { name: 'Trigger metadata for document #1' });
    if (stage === 'metadata') expect(metadata).toBeEnabled();
    else expect(metadata).toBeNull();
    expect(screen.queryByRole('button', { name: 'Run full pipeline for document #1' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Re-run selected' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(stage === 'ocr' ? 'Queues OCR again' : 'Queues Metadata again');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Re-run selected' }));
    await waitFor(() => expect(api.bulkRerun).toHaveBeenCalledWith([1], [stage], 'v1'));
  });

  it('keeps batch work off with an explicitly empty selection of workflow steps', async () => {
    inventoryMock.mockResolvedValueOnce({ items: [doc(1)], enabled_stages: [], total: 1, limit: 500, offset: 0 });
    await renderInventory();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select document #1' }));
    expect(screen.getByRole('button', { name: 'Re-run selected' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Trigger OCR for document #1' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Trigger metadata for document #1' })).toBeNull();
  });

  it('does not promise new stages when reusing a run', async () => {
    inventoryMock.mockImplementation(paginatedInventory);
    vi.mocked(api.triggerDocument).mockResolvedValueOnce({ run_id: 'active-1', created: false });
    await renderInventory();
    fireEvent.click(await screen.findByRole('button', { name: 'Run full pipeline for document #1' }));
    expect(await screen.findByText('Document #1 already has an active run. No stages were added.')).toBeInTheDocument();
    expect(api.triggerDocument).toHaveBeenCalledWith(1, ['ocr', 'metadata'], undefined);
  });

  it('gives icon-only row actions accessible names (#426)', async () => {
    inventoryMock.mockImplementation(paginatedInventory);
    const { container } = await renderInventory();
    await screen.findByRole('checkbox', { name: 'Select document #1' }, { timeout: 2_000 });
    for (const name of [
      'Trigger OCR for document #1',
      'Trigger metadata for document #1',
      'Run full pipeline for document #1'
    ]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    const table = container.querySelector('table')!;
    expect(await axe(table)).toHaveNoViolations();
  });

  it('asks before a bulk re-run with the selected count (#417)', async () => {
    inventoryMock.mockImplementation(paginatedInventory);
    await renderInventory();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select document #1' }, { timeout: 2_000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Re-run selected' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Re-run selection (1)?' });
    expect(await axe(dialog)).toHaveNoViolations();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.bulkRerun).not.toHaveBeenCalled();
  });

  it('distinguishes loading, load failure and empty results (#429)', async () => {
    const first = deferred<InventoryPage>();
    inventoryMock.mockReturnValueOnce(first.promise);
    await renderInventory();

    const table = screen.getByRole('table', { name: 'Document Inventory' });
    expect(await within(table).findByRole('status')).toHaveTextContent('Loading documents');
    await waitFor(() => expect(inventoryMock).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    await act(async () => first.reject(new Error('inventory unavailable')));

    const alert = await within(table).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load documents');
    expect(within(table).queryByText('No documents match the current filters.')).not.toBeInTheDocument();

    inventoryMock.mockResolvedValueOnce({ items: [], total: 0, offset: 0, limit: 500 });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await within(table).findByText('No documents match the current filters.')).toBeInTheDocument();
    expect(within(table).queryByRole('alert')).not.toBeInTheDocument();
  });
});
