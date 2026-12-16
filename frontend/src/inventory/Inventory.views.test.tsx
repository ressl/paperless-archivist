import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type InventoryItem, type InventorySavedView } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { navigate } from '../lib/router';

expect.extend(toHaveNoViolations);

const doc: InventoryItem = {
  paperless_document_id: 9,
  title: 'Invoice nine',
  current_tags: [],
  ocr_status: 'succeeded',
  metadata_status: 'succeeded',
  needs_review: false,
  complete: true,
  correspondent_id: 7,
  correspondent_name: 'ACME Bank',
  document_type_id: 3,
  document_type_name: 'Invoice'
};

const savedView: InventorySavedView = {
  id: 'view-1',
  name: 'ACME invoices',
  query: 'correspondent=7&document_type=3',
  created_at: '2026-09-27T10:00:00Z',
  updated_at: '2026-09-27T10:00:00Z'
};

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      inventory: vi.fn(async () => ({ items: [doc], total: 1, offset: 0, limit: 500 })),
      paperlessCorrespondents: vi.fn(async () => ({ items: [{ id: 7, name: 'ACME Bank' }], truncated: false })),
      paperlessDocumentTypes: vi.fn(async () => ({ items: [{ id: 3, name: 'Invoice' }], truncated: false })),
      inventoryViews: vi.fn(async () => ({ items: [savedView] })),
      createInventoryView: vi.fn(async (name: string, query: string) => ({ ...savedView, id: 'view-2', name, query })),
      deleteInventoryView: vi.fn(async () => ({ ok: true }))
    }
  };
});

const inventoryMock = vi.mocked(api.inventory);

async function renderInventory(waitForDocument = true) {
  const { Inventory } = await import('./Inventory');
  render(
    <I18nProvider>
      <Inventory setError={() => undefined} />
    </I18nProvider>
  );
  if (waitForDocument) await screen.findByText('Invoice nine');
}

describe('<Inventory> correspondent/type filters, saved views and export (#447)', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/inventory');
  });

  it('shows the Paperless names and filters by correspondent server-side', async () => {
    await renderInventory();
    expect(screen.getByText('ACME Bank · Invoice')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced filters' }));
    const select = await screen.findByLabelText('Correspondent');
    await within(select).findByRole('option', { name: 'ACME Bank' });
    fireEvent.change(select, { target: { value: '7' } });
    await waitFor(
      () => expect(inventoryMock).toHaveBeenLastCalledWith(expect.objectContaining({ correspondent: ['7'] })),
      { timeout: 2_000 }
    );
    expect(window.location.search).toBe('?correspondent=7');
    const csv = screen.getByRole('link', { name: 'Export CSV' });
    expect(csv).toHaveAttribute('href', '/api/inventory/export?correspondent=7&format=csv');
    expect(screen.getByRole('link', { name: 'Export JSON' })).toHaveAttribute(
      'href',
      '/api/inventory/export?correspondent=7&format=json'
    );
  });

  it('can filter on rejected stage decisions and only offers running on the run', async () => {
    await renderInventory();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced filters' }));
    for (const name of ['OCR status', 'Metadata status']) {
      const group = within(screen.getByRole('group', { name }));
      expect(group.queryByLabelText('Running')).toBeNull();
      expect(group.queryByLabelText('Out of date')).toBeNull();
      fireEvent.click(group.getByLabelText('Rejected'));
    }
    expect(within(screen.getByRole('group', { name: 'Run status' })).getByLabelText('Running')).toBeEnabled();
    await waitFor(() => expect(inventoryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ ocr_status: ['rejected'], metadata_status: ['rejected'] })
    ));
    expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute(
      'href', '/api/inventory/export?ocr_status=rejected&metadata_status=rejected&format=csv'
    );
  });

  it('reveals advanced filters from a link and removes one without losing a shortcut or other filters', async () => {
    window.history.replaceState(null, '', '/inventory?ocr_status=failed,skipped&has_error=false&correspondent=7,none&document_type=66');
    await renderInventory();
    const filters = within(screen.getByRole('group', { name: 'Active filters' }));
    expect(filters.getByRole('button', { name: 'Remove Correspondent (ACME Bank, Not set)' })).toBeInTheDocument();
    expect(filters.getByRole('button', { name: 'Remove Document type (#66)' })).toBeInTheDocument();
    expect(filters.getByRole('button', { name: 'Remove Has error (No)' })).toBeInTheDocument();
    fireEvent.click(filters.getByRole('button', { name: 'Remove OCR status (Skipped)' }));
    expect(screen.getByRole('button', { name: 'Failed OCR' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toBe('?ocr_status=failed&has_error=false&correspondent=7%2Cnone&document_type=66');
    fireEvent.click(filters.getByRole('button', { name: 'Remove Has error (No)' }));
    expect(window.location.search).toBe('?ocr_status=failed&correspondent=7%2Cnone&document_type=66');
  });

  it('keeps both constraints visible when a link combines a document ID with a title search', async () => {
    window.history.replaceState(null, '', '/inventory?id=9&q=Invoice');
    await renderInventory();
    expect(screen.getByRole('textbox', { name: 'Search by ID or title…' })).toHaveValue('9');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Search (Invoice)' }));
    expect(window.location.search).toBe('?id=9');
  });

  it('synchronises same-page navigation with the rows, selection, search box and export', async () => {
    window.history.replaceState(null, '', '/inventory?id=9');
    await renderInventory();
    const input = screen.getByRole('textbox', { name: 'Search by ID or title…' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document #9' }));
    act(() => { navigate('/inventory'); });
    expect(input).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Re-run selected' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute('href', '/api/inventory/export?format=csv');
    await waitFor(() => expect(inventoryMock).toHaveBeenCalledTimes(2));
    expect(inventoryMock.mock.lastCall?.[0]?.id).toBeUndefined();
    act(() => { navigate('/inventory?q=Invoice&needs_review=false'); });
    expect(input).toHaveValue('Invoice');
    await waitFor(() => expect(inventoryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: 'Invoice', needs_review: false })
    ));
  });

  it('keeps draft searches separate from actions on the applied result until Enter or Escape', async () => {
    window.history.replaceState(null, '', '/inventory?q=Invoice');
    await renderInventory();
    const input = screen.getByRole('textbox', { name: 'Search by ID or title…' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document #9' }));
    fireEvent.change(input, { target: { value: 'March' } });
    expect(screen.getByRole('button', { name: 'Save view' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Re-run selected' })).toBeDisabled();
    expect(screen.queryByRole('link', { name: 'Export CSV' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Export JSON' })).toBeNull();
    expect(screen.getByText(/Press Enter to search/)).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(window.location.search).toBe('?q=Invoice');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('Invoice');
    expect(screen.getByRole('button', { name: 'Re-run selected' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute(
      'href', '/api/inventory/export?q=Invoice&format=csv'
    );
    fireEvent.change(input, { target: { value: '0009' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(window.location.search).toBe('?id=9');
    expect(input).toHaveValue('9');
    expect(screen.getByRole('button', { name: 'Save view' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Re-run selected' })).toBeDisabled();
  });

  it('leaves a numeric title search intact and keeps an out-of-range document ID out of the request', async () => {
    window.history.replaceState(null, '', '/inventory?q=2026');
    await renderInventory();
    const input = screen.getByRole('textbox', { name: 'Search by ID or title…' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(window.location.search).toBe('?q=2026');
    fireEvent.change(input, { target: { value: '2147483648' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(window.location.search).toBe('?q=2026');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(input).toHaveValue('2026');
    expect(inventoryMock).toHaveBeenCalledTimes(1);
  });

  it.each(['id=abc', 'id=0', 'id=1e2', 'id=2147483648', 'has_error=maybe', 'q=first&q=second'])(
    'does not turn an invalid shared filter into a different query (%s)', async (query) => {
      window.history.replaceState(null, '', '/inventory?' + query);
      await renderInventory(false);
      expect(screen.getByRole('alert')).toHaveTextContent(/invalid or repeated filter/i);
      expect(inventoryMock).not.toHaveBeenCalled();
      expect(screen.queryByRole('link', { name: 'Export CSV' })).toBeNull();
      expect(window.location.search).toBe('?' + query);
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
      expect(window.location.search).toBe('');
      await screen.findByText('Invoice nine');
      expect(inventoryMock).toHaveBeenCalledTimes(1);
    }
  );

  it('preserves advanced status choices and explicit false filters in the URL, request and export', async () => {
    window.history.replaceState(null, '', '/inventory?ocr_status=skipped,failed&has_error=false');
    await renderInventory();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced filters' }));
    const ocr = within(screen.getByRole('group', { name: 'OCR status' }));
    const errors = screen.getByRole('combobox', { name: 'Has error' });
    expect(errors).toHaveDisplayValue('No');
    expect(ocr.getByRole('checkbox', { name: 'Skipped' })).toBeChecked();
    expect(ocr.getByRole('checkbox', { name: 'Failed' })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Failed OCR' }));
    expect(ocr.getByRole('checkbox', { name: 'Skipped' })).toBeChecked();
    expect(ocr.getByRole('checkbox', { name: 'Failed' })).not.toBeChecked();
    await waitFor(() => expect(inventoryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ ocr_status: ['skipped'], has_error: false })
    ));
    expect(window.location.search).toBe('?ocr_status=skipped&has_error=false');
    expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute(
      'href', '/api/inventory/export?ocr_status=skipped&has_error=false&format=csv'
    );
    fireEvent.change(errors, { target: { value: '' } });
    await waitFor(() => expect(window.location.search).toBe('?ocr_status=skipped'));
  });

  it('applies a saved view and saves the current filters as a new one', async () => {
    await renderInventory();
    const picker = await screen.findByRole('combobox', { name: 'Saved views' });
    await within(picker).findByRole('option', { name: 'ACME invoices' });
    fireEvent.change(picker, { target: { value: 'view-1' } });
    await waitFor(
      () =>
        expect(inventoryMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ correspondent: ['7'], document_type: ['3'] })
        ),
      { timeout: 2_000 }
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save view' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'View name' }), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.createInventoryView).toHaveBeenCalledWith('Mine', '?correspondent=7&document_type=3')
    );
    expect(await screen.findByText('Saved view "Mine".')).toBeInTheDocument();
    expect(await axe(screen.getByRole('combobox', { name: 'Saved views' }).closest('.toolbar') as HTMLElement)).toHaveNoViolations();
  });

  it('shows changed filters and restores the chosen view without writing it', async () => {
    await renderInventory();
    const picker = screen.getByRole('combobox', { name: 'Saved views' });
    fireEvent.change(picker, { target: { value: 'view-1' } });
    expect(screen.queryByRole('button', { name: 'Restore view' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Failed OCR' }));
    expect(window.location.search).toContain('ocr_status=failed');
    expect(screen.getByRole('button', { name: 'Update view' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Restore view' }));
    expect(window.location.search).toBe('?correspondent=7&document_type=3');
    expect(picker).toHaveValue('view-1');
    expect(screen.queryByRole('button', { name: 'Restore view' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Update view' })).toBeDisabled();
    expect(api.createInventoryView).not.toHaveBeenCalled();
  });

  it('offers a retry for a transient views failure and keeps exports usable', async () => {
    vi.mocked(api.inventoryViews).mockRejectedValueOnce(new Error('offline'));
    await renderInventory();
    expect(screen.getByRole('link', { name: 'Export CSV' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reload saved views' }));
    expect(await screen.findByRole('option', { name: 'ACME invoices' })).toBeInTheDocument();
    expect(api.inventoryViews).toHaveBeenCalledTimes(2);
  });

  it('keeps the confirmed new view available after a list refresh failure', async () => {
    await renderInventory();
    vi.mocked(api.inventoryViews).mockRejectedValueOnce(new Error('list failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Save view' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'View name' }), { target: { value: 'New' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved view "New".')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Saved views' })).toHaveValue('view-2');
    expect(screen.getByRole('button', { name: 'Reload saved views' })).toBeInTheDocument();
    expect(api.createInventoryView).toHaveBeenCalledTimes(1);
  });

  it('confirms before deleting a saved view', async () => {
    await renderInventory();
    const picker = await screen.findByRole('combobox', { name: 'Saved views' });
    await within(picker).findByRole('option', { name: 'ACME invoices' });
    fireEvent.change(picker, { target: { value: 'view-1' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete view' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete saved view "ACME invoices"?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.deleteInventoryView).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete view' }));
    const again = await screen.findByRole('alertdialog');
    fireEvent.click(within(again).getByRole('button', { name: 'Delete view' }));
    await waitFor(() => expect(api.deleteInventoryView).toHaveBeenCalledWith('view-1'));
  });
});
