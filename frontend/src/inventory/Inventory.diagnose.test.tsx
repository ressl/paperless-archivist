import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError, api, type InventoryItem } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';

const doc: InventoryItem = {
  paperless_document_id: 7,
  title: 'Doc seven',
  current_tags: [],
  ocr_status: 'succeeded',
  metadata_status: 'never',
  needs_review: false,
  complete: false
};

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      inventory: vi.fn(async () => ({ items: [doc], total: 1, offset: 0, limit: 500 })),
      inventoryMetadataTrace: vi.fn()
    }
  };
});

const traceMock = vi.mocked(api.inventoryMetadataTrace);

async function openDiagnose(setError: (value: string | null) => void) {
  const { Inventory } = await import('./Inventory');
  render(
    <I18nProvider>
      <Inventory setError={setError} />
    </I18nProvider>
  );
  fireEvent.click(await screen.findByTitle('Diagnose metadata', {}, { timeout: 2_000 }));
}

describe('<Inventory> diagnose error handling (#432)', () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/inventory');
    traceMock.mockReset();
  });

  it('shows real validation warnings, reviewed field ids and falsy values without exposing JSON as labels', async () => {
    traceMock.mockResolvedValueOnce({
      paperless_document_id: 7,
      current_state: { title: 'Invoice', tags: [] },
      latest_run: {
        run_id: 'run-7', stage: 'metadata', status: 'waiting_review',
        created_at: '2026-10-01T00:00:00Z', per_field_outcomes: [
          { field: 'title', outcome: 'review', confidence: 0.62, value: 'New title',
            reason: 'below_threshold', warnings: [{ LowConfidence: { actual: 0.62, threshold: 0.9 } }] },
          { field: 'fields', outcome: 'review', value: [{ field: 45, value: 0 }, { name: 'Paid', value: false }],
            warnings: ['Amount requires confirmation', { DataQuality: 'Check the date' }] },
          { field: 'tags', outcome: 'review', value: ['Pending'], warnings: [{ UnknownTag: 'Pending' }] },
          { field: 'correspondent', outcome: 'review', confidence: 0.899,
            warnings: [{ kind: 'LowConfidence', got: 0.899, threshold: 0.9 }] }
        ]
      }
    });
    await openDiagnose(vi.fn());
    expect(await screen.findByText('New title')).toBeInTheDocument();
    expect(screen.getByText(/62%.*90%/)).toBeInTheDocument();
    expect(screen.getAllByText(/62%/)).toHaveLength(1);
    expect(screen.queryByText('Confidence below threshold')).not.toBeInTheDocument();
    expect(screen.getByText(/89.9%.*90/)).toBeInTheDocument();
    expect(screen.getByText('#45: 0, Paid: false')).toBeInTheDocument();
    expect(screen.getByText('Amount requires confirmation')).toBeInTheDocument();
    expect(screen.getByText('Check the date')).toBeInTheDocument();
    expect(screen.getByText('Unknown tag · Pending')).toBeInTheDocument();
    expect(screen.queryByText(/LowConfidence|UnknownTag|DataQuality/)).not.toBeInTheDocument();
  });

  it('shows the "no run yet" state for a 404 ApiError, whatever its message', async () => {
    traceMock.mockRejectedValue(new ApiError('not found', 404));
    const setError = vi.fn();
    await openDiagnose(setError);
    expect(await screen.findByText('No metadata run has executed for this document yet.')).toBeInTheDocument();
    expect(setError).not.toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('ignores the old 404 after closing and reopening the same document', async () => {
    let rejectFirst!: (reason: unknown) => void;
    traceMock.mockReturnValueOnce(new Promise((_, reject) => { rejectFirst = reject; }));
    traceMock.mockResolvedValueOnce({
      paperless_document_id: 7,
      current_state: { title: 'New state', tags: [] },
      latest_run: {
        run_id: 'run-7', stage: 'metadata', status: 'succeeded',
        created_at: '2026-10-01T00:00:00Z', per_field_outcomes: []
      }
    });
    const setError = vi.fn();
    await openDiagnose(setError);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByTitle('Diagnose metadata'));
    expect(await screen.findByText('New state')).toBeInTheDocument();
    await act(async () => rejectFirst(new ApiError('old response', 404)));
    expect(screen.queryByText('No metadata run has executed for this document yet.')).not.toBeInTheDocument();
    expect(screen.getByText('New state')).toBeInTheDocument();
  });

  it('reports other failures even if the text mentions "no metadata run"', async () => {
    traceMock.mockRejectedValue(new ApiError('no metadata run lock available', 500));
    const setError = vi.fn();
    await openDiagnose(setError);
    await vi.waitFor(() => expect(setError).toHaveBeenCalledWith('no metadata run lock available'));
    expect(screen.queryByText('No metadata run has executed for this document yet.')).not.toBeInTheDocument();
  });
});
