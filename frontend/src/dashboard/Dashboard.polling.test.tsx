import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Counts, type DashboardLiveStatus, type Permissions, type WorkflowPreview } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { useDashboardLive, useDashboardStats } from './hooks';

expect.extend(toHaveNoViolations);

const counts: Counts = {
  total_documents: 120,
  complete: 100,
  missing_ocr: 10,
  waiting_review: 6,
  failed: 3,
  running: 2,
  never_processed: 8
};

const liveFixture = {
  generated_at: '2026-09-27T10:00:00Z',
  workflow_revision: 'displayed-settings',
  workflow_mode: 'manual_review',
  autopilot_enabled: false,
  workflow_safety: {
    paused: false,
    dry_run: false,
    hourly_document_limit: null,
    daily_document_limit: null,
    hourly_remaining: null,
    daily_remaining: null
  },
  selector: { state: 'idle', title: 'Idle', description: '', last_event_at: null },
  next_selector_scan_at: null,
  llm: { state: 'idle', title: 'Idle', description: '', last_event_at: null },
  paperless: { state: 'idle', title: 'Connected', description: '', last_event_at: null },
  active_runs: [],
  active_jobs: [],
  recent_llm_events: [],
  recent_failures: [],
  needs_attention: []
} as unknown as DashboardLiveStatus;

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      dashboard: vi.fn(),
      dashboardLive: vi.fn(),
      recoveryStatus: vi.fn(async () => ({ older_than_seconds: 600, items: [] })),
      recoverStaleLeases: vi.fn(),
      recoverStuckRuns: vi.fn(),
      unblockJobs: vi.fn(),
      clearProviderCooldown: vi.fn(),
      releaseScheduledRetries: vi.fn(),
      syncPaperless: vi.fn(),
      rerunFailed: vi.fn(),
      queueOcr: vi.fn(async () => ({ queued: 10 })),
      queueFull: vi.fn(),
      batchPreview: vi.fn(),
      workflowPreview: vi.fn(),
      updateWorkflowControls: vi.fn(),
      updateWorkflowMode: vi.fn()
    }
  };
});

const permissions = {
  read_dashboard: true,
  read_runs: true,
  write_runs: true,
  read_inventory: true,
  write_batches: true,
  use_chat: true,
  read_reviews: true,
  write_reviews: true,
  read_settings: true,
  write_settings: true,
  manage_users: true,
  read_audit: true
} as Permissions;

describe('useDashboardLive polling health (#427)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('publishes live and recovery responses slower than a tick and keeps polling each independently', async () => {
    const recovery = { older_than_seconds: 300, items: [] };
    vi.mocked(api.dashboardLive).mockImplementation(() =>
      new Promise((resolve) => window.setTimeout(() => resolve(liveFixture), 7_000))
    );
    vi.mocked(api.recoveryStatus).mockImplementation(() =>
      new Promise((resolve) => window.setTimeout(() => resolve(recovery), 12_000))
    );
    const { result } = renderHook(() => useDashboardLive(true));
    await act(() => vi.advanceTimersByTimeAsync(12_500));
    expect(result.current.live).toEqual(liveFixture);
    expect(result.current.recovery).toEqual(recovery);
    expect(api.dashboardLive).toHaveBeenCalledTimes(2);
    expect(api.recoveryStatus).toHaveBeenCalledTimes(1);
  });

  it('keeps slow statistics and aborts obsolete requests on a range switch or unmount', async () => {
    const dashboard = vi.mocked(api.dashboard);
    dashboard.mockImplementation(() =>
      new Promise((resolve) => window.setTimeout(() => resolve({ counts, stats: null } as never), 37_000))
    );
    const { result, rerender, unmount } = renderHook(
      ({ range }: { range: '24h' | '7d' }) => useDashboardStats(range), { initialProps: { range: '24h' } }
    );
    await act(() => vi.advanceTimersByTimeAsync(37_500));
    expect(result.current.counts.total_documents).toBe(120);
    expect(dashboard).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(22_500));
    expect(dashboard).toHaveBeenCalledTimes(2);
    rerender({ range: '7d' });
    expect(dashboard.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(dashboard.mock.calls[2][0]).toBe('7d');
    const signal = dashboard.mock.calls[2][1]?.signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it('lets an explicit refresh supersede a pending poll without accepting a late result', async () => {
    let finish!: (value: DashboardLiveStatus) => void;
    const newer = { ...liveFixture, workflow_revision: 'newer' };
    vi.mocked(api.dashboardLive)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(newer);
    const { result } = renderHook(() => useDashboardLive(false));
    const signal = vi.mocked(api.dashboardLive).mock.calls[0][0]?.signal;
    await act(() => result.current.reload());
    expect(signal?.aborted).toBe(true);
    await act(async () => finish(liveFixture));
    expect(result.current.live).toEqual(newer);
    expect(result.current.health.stale).toBe(false);
    expect(api.recoveryStatus).not.toHaveBeenCalled();
  });

  it('releases a stalled poll for the next retry and cleans up on unmount', async () => {
    const dashboard = vi.mocked(api.dashboardLive);
    dashboard.mockImplementationOnce((options) => new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
    })).mockResolvedValue(liveFixture);
    const { result, unmount } = renderHook(() => useDashboardLive(false));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(dashboard).toHaveBeenCalledTimes(1);
    expect(result.current.health).toEqual({ stale: true, failures: 1 });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(dashboard).toHaveBeenCalledTimes(2);
    expect(result.current.live).toEqual(liveFixture);
    expect(result.current.health.stale).toBe(false);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off on repeated failures and clears the stale flag after a success', async () => {
    vi.mocked(api.dashboardLive).mockRejectedValue(new Error('api down'));
    const { result } = renderHook(() => useDashboardLive(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.health.stale).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    // Without backoff a 5s poll would have fired 13 times in 60s; with
    // 5s/10s/20s/40s gaps only t=0, 5, 15 and 35s hit the API.
    expect(api.dashboardLive).toHaveBeenCalledTimes(4);
    expect(result.current.health.failures).toBe(4);

    vi.mocked(api.dashboardLive).mockResolvedValue(liveFixture);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(api.dashboardLive).toHaveBeenCalledTimes(5);
    expect(result.current.health).toEqual({ stale: false, failures: 0 });
    expect(result.current.live).toEqual(liveFixture);
  });
});

async function renderDashboard(setError = vi.fn(), setSuccess = vi.fn(), onNavigate = vi.fn()) {
  const { Dashboard } = await import('./Dashboard');
  render(
    <I18nProvider>
      <Dashboard setError={setError} setSuccess={setSuccess} canManageSettings permissions={permissions} onNavigate={onNavigate} />
    </I18nProvider>
  );
  return setError;
}

const preview: WorkflowPreview = {
  revision: 'settings-1', mode: 'manual_review', paused: false, dry_run: false,
  eligible_reviews: 72, eligible_documents: 56
};

describe('<Dashboard> polling indicator and confirmations', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.mocked(api.dashboard).mockResolvedValue({ counts, stats: null } as never);
    vi.mocked(api.recoveryStatus).mockResolvedValue({ older_than_seconds: 600, items: [] });
    vi.mocked(api.dashboardLive).mockResolvedValue(liveFixture);
    vi.mocked(api.workflowPreview).mockResolvedValue(preview);
    vi.mocked(api.batchPreview).mockResolvedValue({
      ...preview, enabled_stages: ['ocr', 'metadata'], counts: { missing_ocr: 7, full: 11, failed: 3 }
    });
  });

  it('shows an inline stale indicator instead of the global error banner (#427)', async () => {
    vi.mocked(api.dashboardLive).mockRejectedValue(new Error('api down'));
    const setError = await renderDashboard();

    expect(await screen.findByText(/Live data may be out of date/)).toBeInTheDocument();
    expect(setError).not.toHaveBeenCalledWith(expect.stringMatching(/api down/));
  });

  it('uses full recovery counts and reports the actual result even when the next refresh fails', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.recoveryStatus).mockResolvedValueOnce({
      older_than_seconds: 720, items: [], counts: { stale_leases: 103, stuck_runs: 3 }
    }).mockRejectedValueOnce(new Error('offline'));
    vi.mocked(api.recoverStuckRuns).mockResolvedValueOnce({
      older_than_seconds: 720,
      summary: { stale_leases_requeued: 0, stuck_runs_failed: 1, stuck_runs_completed: 2 }
    });
    const setSuccess = vi.fn();
    const setError = await renderDashboard(vi.fn(), setSuccess);
    const drawer = within(await screen.findByRole('dialog'));
    await drawer.findByText('Stale leases: 103');
    await drawer.findByText('Stuck runs: 3');
    const action = drawer.getByRole('button', { name: 'Recover runs' });
    fireEvent.click(action);
    await waitFor(() => expect(api.recoverStuckRuns).toHaveBeenCalledWith(720));
    await drawer.findByText(/Recovery counts are unavailable/);
    expect(setSuccess).toHaveBeenCalledWith(expect.stringMatching(/2.+1/));
    expect(setError).not.toHaveBeenCalledWith(expect.any(String));
    expect(action).toBeDisabled();
    expect(drawer.queryByText('Stuck runs: 3')).toBeNull();
    fireEvent.click(drawer.getByRole('button', { name: 'Refresh' }));
    await drawer.findByText('Stuck runs: 0');
    expect(drawer.queryByText(/Recovery counts are unavailable/)).toBeNull();
  });

  it('distinguishes a failed initial recovery poll from an empty queue', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.recoveryStatus).mockRejectedValueOnce(new Error('offline'));
    await renderDashboard();
    const drawer = within(await screen.findByRole('dialog'));
    await drawer.findByText(/Recovery counts are unavailable/);
    expect(drawer.queryByText('Stale leases: 0')).toBeNull();
    expect(drawer.queryByText('Stuck runs: 0')).toBeNull();
  });

  it('sends review dependencies to the review queue and retries failures without lifting cooldowns', async () => {
    const blocked = {
      kind: 'blocked_jobs', severity: 'critical', title: 'Fallback', description: 'Fallback',
      action_key: 'dashboard.alerts.action.unblock_jobs', count: 3,
      details: { blocked_by_failed: 2, blocked_by_review: 1 }
    };
    vi.mocked(api.dashboardLive).mockResolvedValueOnce({
      ...liveFixture, needs_attention: [blocked]
    }).mockResolvedValue({
      ...liveFixture, needs_attention: [{
        ...blocked, count: 1, severity: 'info', action_key: 'dashboard.alerts.action.open_reviews',
        details: { blocked_by_failed: 0, blocked_by_review: 1 }
      }]
    });
    vi.mocked(api.unblockJobs).mockResolvedValueOnce({ predecessors_requeued: 2, runs_unblocked: 2, cooldowns_cleared: 0 });
    const navigate = vi.fn();
    await renderDashboard(vi.fn(), vi.fn(), navigate);
    expect(await screen.findByText(/Waiting on failed steps \(2\) or on approval \(1\)/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed steps' }));
    expect(api.unblockJobs).toHaveBeenCalledWith({ clear_provider_cooldowns: false });
    const reviews = await screen.findByRole('button', { name: 'Open reviews' });
    await waitFor(() => expect(reviews).toBeEnabled());
    fireEvent.click(reviews);
    expect(navigate).toHaveBeenCalledWith('reviews');
    expect(api.unblockJobs).toHaveBeenCalledTimes(1);
    expect(api.clearProviderCooldown).not.toHaveBeenCalled();
  });

  it('shows the scope of lifting cooldowns and distinguishes the two quota windows', async () => {
    vi.mocked(api.dashboardLive).mockResolvedValueOnce({
      ...liveFixture,
      needs_attention: [
        { kind: 'provider_cooldown', severity: 'critical', title: 'Fallback', description: 'Fallback',
          details: { providers: ['Local', 'Hosted'] }, action_key: 'dashboard.alerts.action.clear_provider_cooldown' },
        { kind: 'quota_low', severity: 'warning', title: 'Fallback', description: 'Fallback', details: { window: 'hourly' } },
        { kind: 'quota_low', severity: 'warning', title: 'Fallback', description: 'Fallback', details: { window: 'daily' } },
        { kind: 'other', severity: 'info', title: 'New server alert', description: 'New details' }
      ]
    });
    vi.mocked(api.clearProviderCooldown).mockResolvedValueOnce({ cleared: 2, released: 5 });
    const success = vi.fn();
    await renderDashboard(vi.fn(), success);
    await screen.findByText(/limit was reached for Local, Hosted/);
    expect(screen.getByText('Hourly quota remaining')).toBeVisible();
    expect(screen.getByText('Daily quota remaining')).toBeVisible();
    expect(screen.getByText('New server alert')).toBeVisible();
    const open = screen.getByRole('button', { name: 'Lift cooldowns' });
    fireEvent.click(open);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveAccessibleDescription(/all scheduled retries/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.clearProviderCooldown).not.toHaveBeenCalled();
    fireEvent.click(open);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Lift cooldowns' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith(expect.stringMatching(/2.+5/)));
    expect(api.clearProviderCooldown).toHaveBeenCalledTimes(1);
  });

  it('keeps a partial sync warning visible until a complete custom field list arrives', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.syncPaperless)
      .mockResolvedValueOnce({ documents: 35, custom_fields: 0, custom_fields_synced: false })
      .mockRejectedValueOnce(new ApiError('Sync superseded', 409))
      .mockResolvedValueOnce({ documents: 0, custom_fields: 0, custom_fields_synced: true });
    const setSuccess = vi.fn();
    const setError = await renderDashboard(vi.fn(), setSuccess);
    const drawer = within(await screen.findByRole('dialog', { name: 'Operator tools' }));
    const sync = drawer.getByRole('button', { name: 'Sync' });
    fireEvent.click(sync);
    expect(await drawer.findByText(/previous field list/)).toBeVisible();
    expect(setError).toHaveBeenCalledWith(expect.stringMatching(/35.+previous field list/));
    expect(setSuccess).not.toHaveBeenCalled();
    fireEvent.click(sync);
    await waitFor(() => expect(setError).toHaveBeenCalledWith('Sync superseded'));
    expect(drawer.getByText(/previous field list/)).toBeVisible();
    fireEvent.click(sync);
    await waitFor(() => expect(setSuccess).toHaveBeenCalledWith('Documents synced (0).'));
    expect(drawer.queryByText(/previous field list/)).toBeNull();
  });

  it('keeps manual OCR available while an empty workflow disables pipeline actions', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.dashboardLive).mockResolvedValue({ ...liveFixture, enabled_stages: [] });
    await renderDashboard();
    const drawer = within(await screen.findByRole('dialog', { name: 'Operator tools' }));
    expect(await drawer.findByText('No workflow steps are enabled.')).toBeVisible();
    expect(drawer.getByRole('button', { name: 'Queue OCR' })).toBeEnabled();
    expect(drawer.getByRole('button', { name: 'Queue Full' })).toBeDisabled();
    expect(drawer.getByRole('button', { name: 'Re-run all failed' })).toBeDisabled();
  });

  it('uses actual batch candidates and keeps confirmation disabled after preview errors or an empty result', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.batchPreview)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ ...preview, enabled_stages: [], counts: { missing_ocr: 1, full: 0, failed: 0 } })
      .mockResolvedValueOnce({
        ...preview, mode: 'full_auto', paused: true, revision: 'new', enabled_stages: ['metadata'],
        counts: { missing_ocr: 1, full: 17, failed: 2 }
      });
    vi.mocked(api.queueFull).mockRejectedValueOnce(new ApiError('conflict', 409));
    const setError = await renderDashboard();
    const drawer = within(await screen.findByRole('dialog', { name: 'Operator tools' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Queue Full' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    const submit = dialog.getByRole('button', { name: 'Queue Full' });
    expect(await dialog.findByText(/Nothing was queued/)).toBeVisible();
    expect(submit).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Retry' }));
    expect(await dialog.findByText(/No documents currently match/)).toBeVisible();
    expect(submit).toBeDisabled();
    expect(api.queueFull).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Retry' }));
    expect(await dialog.findByText('17')).toBeVisible();
    expect(dialog.getByText(/· Metadata/)).toBeVisible();
    expect(dialog.getByText(/even while automatic selection is paused/)).toBeVisible();
    fireEvent.click(submit);
    await waitFor(() => expect(setError).toHaveBeenCalledWith(expect.stringMatching(/Settings changed/)));
    expect(api.queueFull).toHaveBeenCalledExactlyOnceWith('new');
  });

  it('does not queue a batch after a slow preview was cancelled', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.batchPreview).mockImplementationOnce(() => new Promise(() => {}));
    await renderDashboard();
    const drawer = within(await screen.findByRole('dialog', { name: 'Operator tools' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Queue Full' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByRole('button', { name: 'Queue Full' })).toBeDisabled();
    const signal = vi.mocked(api.batchPreview).mock.calls[0][0]?.signal;
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(signal?.aborted).toBe(true);
    expect(api.queueFull).not.toHaveBeenCalled();
  });

  it('reports created and reused runs separately after retrying failures', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    vi.mocked(api.rerunFailed).mockResolvedValueOnce({ queued: 3, candidates: 3, created: 1, reused: 2 });
    const setSuccess = vi.fn();
    await renderDashboard(vi.fn(), setSuccess);
    const drawer = within(await screen.findByRole('dialog', { name: 'Operator tools' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Re-run all failed' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(await dialog.findByText('3')).toBeVisible();
    fireEvent.click(dialog.getByRole('button', { name: 'Re-run all failed' }));
    expect(api.rerunFailed).toHaveBeenCalledWith(preview.revision);
    await waitFor(() => expect(setSuccess).toHaveBeenCalledWith('New runs queued (1) · Already active (2)'));
  });

  it('asks before queueing OCR and states the scope (#417)', async () => {
    window.localStorage.setItem('dashboard.drawer_open', 'true');
    const setSuccess = vi.fn();
    vi.mocked(api.queueOcr).mockResolvedValueOnce({ queued: 7 });
    await renderDashboard(vi.fn(), setSuccess);
    const drawer = await screen.findByRole('dialog', { name: 'Operator tools' });
    await waitFor(() => expect(api.dashboard).toHaveBeenCalled());

    fireEvent.click(within(drawer).getByRole('button', { name: 'Queue OCR' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Queue OCR for all documents without OCR?' });
    expect(await within(dialog).findByText('7')).toBeVisible();
    expect(dialog).toHaveAccessibleDescription(/workflow tag rules/);
    expect(await axe(dialog)).toHaveNoViolations();

    // Escape closes only the confirmation, not the maintenance drawer.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Operator tools' })).toBeInTheDocument();
    expect(api.queueOcr).not.toHaveBeenCalled();

    fireEvent.click(within(drawer).getByRole('button', { name: 'Queue OCR' }));
    const current = within(await screen.findByRole('alertdialog'));
    await current.findByText('7');
    fireEvent.click(current.getByRole('button', { name: 'Queue OCR' }));
    await waitFor(() => expect(api.queueOcr).toHaveBeenCalledTimes(1));
    expect(api.queueOcr).toHaveBeenCalledWith(preview.revision);
    expect(setSuccess).toHaveBeenCalledWith('New runs queued (7).');
  });

  it('waits for the scope and binds the decision to the displayed settings', async () => {
    let resolve!: (data: WorkflowPreview) => void;
    vi.mocked(api.workflowPreview).mockReturnValueOnce(new Promise((accept) => { resolve = accept; }));
    vi.mocked(api.updateWorkflowMode).mockRejectedValueOnce(new ApiError('stale', 409));
    const setError = await renderDashboard();
    fireEvent.click(await screen.findByRole('button', { name: /Full autopilot/ }));
    const dialog = await screen.findByRole('alertdialog');
    const accept = within(dialog).getByRole('button', { name: 'Switch mode' });
    expect(accept).toBeDisabled();
    await act(async () => resolve(preview));
    expect(dialog).toHaveTextContent('Eligible suggestions72');
    expect(dialog).toHaveTextContent('Documents affected56');
    expect(accept).toBeEnabled();
    expect(await axe(dialog)).toHaveNoViolations();
    fireEvent.click(accept);
    await waitFor(() => expect(api.updateWorkflowMode).toHaveBeenCalledWith('full_auto', 'settings-1'));
    await waitFor(() => expect(setError).toHaveBeenCalledWith(expect.stringMatching(/Settings changed/)));
  });

  it('does not resume another operator’s new full autopilot mode from an outdated review screen', async () => {
    const paused = { ...liveFixture, workflow_safety: { ...liveFixture.workflow_safety, paused: true } };
    vi.mocked(api.dashboardLive).mockResolvedValueOnce(paused).mockResolvedValue({
      ...paused, workflow_revision: 'other-settings', workflow_mode: 'full_auto'
    });
    vi.mocked(api.updateWorkflowControls).mockRejectedValueOnce(new ApiError('conflict', 409));
    const setError = await renderDashboard();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.updateWorkflowControls).toHaveBeenCalledWith({
      paused: false, expected_revision: 'displayed-settings'
    }));
    await waitFor(() => expect(setError).toHaveBeenCalledWith(expect.stringMatching(/Settings changed/)));
    await waitFor(() => expect(screen.getByRole('button', { name: /Full autopilot/ })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await screen.findByRole('alertdialog', { name: 'Resume full autopilot?' });
    expect(api.updateWorkflowControls).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed workflow change if the follow-up live refresh fails', async () => {
    vi.mocked(api.dashboardLive).mockResolvedValueOnce(liveFixture).mockRejectedValue(new Error('refresh failed'));
    vi.mocked(api.updateWorkflowControls).mockResolvedValueOnce({
      revision: 'saved-settings', workflow: { mode: 'manual_review', paused: true, dry_run: false }
    } as never);
    const setError = await renderDashboard();
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    await screen.findByRole('button', { name: 'Resume' });
    expect(await screen.findByText(/Live data may be out of date/)).toBeInTheDocument();
    expect(setError).not.toHaveBeenCalledWith(expect.any(String));
    vi.mocked(api.updateWorkflowControls).mockRejectedValueOnce(new ApiError('conflict', 409));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(api.updateWorkflowControls).toHaveBeenLastCalledWith({ paused: false, expected_revision: 'saved-settings' });
  });

  it('previews existing reviews before resuming full auto and can retry the preview', async () => {
    vi.mocked(api.dashboardLive).mockResolvedValue({
      ...liveFixture, workflow_mode: 'full_auto', workflow_safety: { ...liveFixture.workflow_safety, paused: true }
    });
    vi.mocked(api.workflowPreview).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...preview, mode: 'full_auto', paused: true });
    vi.mocked(api.updateWorkflowControls).mockResolvedValueOnce({
      workflow: { mode: 'full_auto', paused: false, dry_run: false }
    } as never);
    await renderDashboard();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Resume full autopilot?' }));
    fireEvent.click(await dialog.findByRole('button', { name: 'Retry' }));
    await dialog.findByText('Eligible suggestions');
    expect(api.updateWorkflowControls).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.updateWorkflowControls).toHaveBeenCalledWith({
      paused: false, expected_revision: 'settings-1'
    }));
  });

  it('asks before handing control to the autopilot (#417)', async () => {
    await renderDashboard();
    const fullAuto = await screen.findByRole('button', { name: /Full autopilot/ });
    await waitFor(() => expect(fullAuto).toBeEnabled());

    fireEvent.click(fullAuto);
    const dialog = await screen.findByRole('alertdialog', { name: 'Switch to Full autopilot?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.updateWorkflowMode).not.toHaveBeenCalled();
  });
});
