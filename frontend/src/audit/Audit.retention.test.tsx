import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type RetentionPreview } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';

expect.extend(toHaveNoViolations);

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      auditSearch: vi.fn(async () => ({ items: [], next_cursor: null })),
      auditIntegrity: vi.fn(async () => ({
        ok: true,
        checked_events: 0,
        v1_events: 0,
        v2_events: 0,
        legacy_events: 0,
        legacy_precision_events: 0
      })),
      retentionPreview: vi.fn(),
      applyAuditRetention: vi.fn(async () => ({ ai_artifacts_deleted: 2, audit_events_deleted: 5, ocr_page_cache_deleted: 1, provider_calls_deleted: 3, pipeline_runs_deleted: 4, jobs_deleted: 6, dashboard_snapshots_deleted: 7 }))
    }
  };
});

const preview: RetentionPreview = {
  revision: 'ad6c2988-7376-4f9f-aadf-b0726c1e3ce3',
  as_of: '2026-07-13T18:43:00.012345Z',
  audit_retention_days: 365, ai_artifact_retention_days: 30, runs_retention_days: 90,
  counts: {
    ai_artifacts: 2, audit_events: 5, ocr_page_cache: 1, provider_calls: 3,
    pipeline_runs: 4, jobs: 6, dashboard_snapshots: 7
  }
};

const setError = vi.fn();

async function renderAudit(canManageSettings = true) {
  const { Audit } = await import('./Audit');
  render(
    <I18nProvider>
      <Audit setError={setError} canManageSettings={canManageSettings} />
    </I18nProvider>
  );
  await waitFor(() => expect(api.auditIntegrity).toHaveBeenCalled());
}

describe('<Audit> retention confirmation (#417)', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.mocked(api.retentionPreview).mockResolvedValue(preview);
  });

  it('keeps the management action out of the read-only log', async () => {
    await renderAudit(false);
    expect(screen.queryByRole('button', { name: 'Preview retention' })).not.toBeInTheDocument();
    expect(api.retentionPreview).not.toHaveBeenCalled();
  });

  it('disables confirmation while loading and aborts the preview on Escape', async () => {
    vi.mocked(api.retentionPreview).mockImplementationOnce(() => new Promise(() => {}));
    await renderAudit();
    fireEvent.click(screen.getByRole('button', { name: 'Preview retention' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Delete records' })).toBeDisabled();
    const signal = vi.mocked(api.retentionPreview).mock.calls[0][0]?.signal;
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(signal?.aborted).toBe(true));
    expect(api.applyAuditRetention).not.toHaveBeenCalled();
  });

  it('allows retry after a failed preview, with no confirmation when nothing is due', async () => {
    vi.mocked(api.retentionPreview).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({
      ...preview, counts: {
        ai_artifacts: 0, audit_events: 0, ocr_page_cache: 0, provider_calls: 0,
        pipeline_runs: 0, jobs: 0, dashboard_snapshots: 0
      }
    });
    await renderAudit();
    fireEvent.click(screen.getByRole('button', { name: 'Preview retention' }));
    const dialog = await screen.findByRole('alertdialog');
    const retry = await within(dialog).findByRole('button', { name: 'Retry' });
    expect(within(dialog).getByRole('button', { name: 'Delete records' })).toBeDisabled();
    fireEvent.click(retry);
    await within(dialog).findByText('No records are due for deletion.');
    expect(within(dialog).getByRole('button', { name: 'Delete records' })).toBeDisabled();
    expect(api.applyAuditRetention).not.toHaveBeenCalled();
  });

  it('requires a new preview when another administrator has changed the settings', async () => {
    vi.mocked(api.applyAuditRetention).mockRejectedValueOnce(new ApiError('changed', 409));
    await renderAudit();
    fireEvent.click(screen.getByRole('button', { name: 'Preview retention' }));
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText('Audit events');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete records' }));
    await waitFor(() => expect(setError).toHaveBeenCalledWith(expect.stringContaining('No records were deleted')));
    expect(screen.queryByText('Retention applied')).not.toBeInTheDocument();
    expect(api.applyAuditRetention).toHaveBeenCalledTimes(1);
  });

  it('states the retention scope and does nothing when cancelled', async () => {
    await renderAudit();
    fireEvent.click(screen.getByRole('button', { name: 'Preview retention' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete expired records?' });
    await within(dialog).findByText('Audit events');
    expect(dialog).toHaveTextContent('older than 365 days');
    expect(dialog).toHaveTextContent('regardless of the filters shown');
    expect(within(dialog).getAllByRole('definition').map(cell => cell.textContent)).toEqual(['5', '7', '2', '3', '1', '4', '6']);
    expect(dialog).toHaveTextContent('older than 30 days');
    expect(dialog).toHaveTextContent('older than 90 days');
    expect(await axe(dialog)).toHaveNoViolations();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.applyAuditRetention).not.toHaveBeenCalled();
  });

  it('applies retention after confirmation', async () => {
    await renderAudit();
    fireEvent.click(screen.getByRole('button', { name: 'Preview retention' }));
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText('Audit events');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete records' }));
    await waitFor(() => expect(api.applyAuditRetention).toHaveBeenCalledTimes(1));
    expect(api.applyAuditRetention).toHaveBeenCalledWith({ revision: preview.revision, as_of: preview.as_of });
    expect(await screen.findByText('Retention applied')).toBeInTheDocument();
    expect(screen.getByText(/4 runs, 6 jobs, 7 dashboard snapshots/)).toBeInTheDocument();
  });
});
