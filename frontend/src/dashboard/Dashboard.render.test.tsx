import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { I18nProvider } from '../i18n/I18nProvider';
import { api } from '../api/client';
import { KpiRow } from './KpiRow';
import { CostPanel } from './CostPanel';
import { ProviderTable } from './ProviderTable';
import type { Counts, DashboardLiveStatus, DashboardStats, Permissions } from '../api/client';

expect.extend(toHaveNoViolations);

// Mock the api module so the Dashboard hooks resolve immediately with our
// fixtures. Each mock returns a resolved Promise — the dashboard's polling
// `useVisibleInterval` fires the tick once on mount and then every N seconds,
// so the first render will see the fixture data once the microtask flushes.
const dashboardFixture: { counts: Counts; stats: DashboardStats } = {
  counts: {
    total_documents: 1200,
    complete: 1000,
    missing_ocr: 10,
    waiting_review: 6,
    failed: 3,
    running: 2,
    never_processed: 80
  },
  stats: {
    generated_at: '2026-05-16T10:00:00Z',
    selected_range: '24h',
    available_ranges: [
      { key: '24h', label: 'Last 24h' },
      { key: '7d', label: 'Last 7 days' }
    ],
    kpis: {
      completion_rate: 0.83,
      open_backlog: 200,
      failure_rate: 0.03,
      review_load: 6,
      running_jobs: 2,
      throughput: 25,
      cost_in_range_usd: 0.42,
      mttc_seconds: 45,
      p95_stage_duration_ms: 1800
    },
    comparison: {
      jobs_created_delta: 4,
      jobs_succeeded_delta: 2,
      jobs_failed_delta: 0,
      open_backlog_delta: -10
    },
    stage_status: [],
    throughput_series: [],
    backlog_series: [],
    job_status: [{ status: 'running', count: 2 }, { status: 'succeeded', count: 100 }],
    run_status: [{ status: 'succeeded', count: 80 }],
    review_status: [{ status: 'pending', count: 6 }],
    provider_usage: [],
    quality: {
      review_decisions: 10,
      review_approved: 8,
      review_edited: 2,
      review_rejected: 0,
      acceptance_rate: 0.9,
      uncertainty_reviews: 1,
      validation_warning_reviews: 0
    },
    cost_series: [],
    cost_breakdown_by_provider: []
  }
};

const liveFixture: DashboardLiveStatus = {
  generated_at: '2026-05-16T10:00:00Z',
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
};

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      dashboard: vi.fn(async () => dashboardFixture),
      dashboardLive: vi.fn(async () => liveFixture),
      recoveryStatus: vi.fn(async () => ({ older_than_seconds: 600, items: [] }))
    }
  };
});

const allPermissions: Permissions = {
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
};

async function renderDashboard() {
  // Lazy-imported AFTER vi.mock has been applied above.
  const { Dashboard } = await import('./Dashboard');
  return render(
    <I18nProvider>
      <Dashboard
        setError={() => undefined}
        setSuccess={() => undefined}
        canManageSettings={true}
        permissions={allPermissions}
      />
    </I18nProvider>
  );
}

function useCompactLayout() {
  return vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches: query === '(max-width: 1100px)',
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false
      }) as MediaQueryList
  );
}

describe('<Dashboard> render smoke', () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    window.localStorage.removeItem('dashboard.range');
    vi.restoreAllMocks();
  });

  it('renders the page heading after the stats fetch resolves', async () => {
    const { findByText } = await renderDashboard();
    // The localized title appears via PageHeader once stats arrive (or even before,
    // since the heading is static).
    const heading = await findByText(/Operations|Dashboard/i, undefined, { timeout: 5000 });
    expect(heading).toBeTruthy();
  });

  it('keeps the current job counts visible when the comparison payload is missing', async () => {
    const stats: DashboardStats = {
      ...dashboardFixture.stats,
      // @ts-expect-error Simulate an incomplete response at the HTTP boundary.
      comparison: null,
      throughput_series: [{
        bucket: '2026-05-16T09:00:00Z', label: '09:00', jobs_failed: 4,
        jobs_created: 9, jobs_succeeded: 5, runs_created: 0, runs_failed: 0, runs_succeeded: 0
      }]
    };
    vi.mocked(api.dashboard).mockResolvedValueOnce({ ...dashboardFixture, stats });
    const { container } = await renderDashboard();
    await waitFor(() => expect(container.querySelector('.job-failure-summary')).toHaveTextContent('Jobs failed 4'));
    expect(container.querySelector('.job-failure-summary .delta')).toBeNull();
  });

  it('keeps failed jobs distinct from document errors and omits comparisons for all time', async () => {
    const stats: DashboardStats = {
      ...dashboardFixture.stats,
      available_ranges: [...dashboardFixture.stats.available_ranges, { key: 'all', label: 'All time' }],
      comparison: { ...dashboardFixture.stats.comparison, jobs_failed_delta: -6 },
      throughput_series: [4, 5].map((jobs_failed, index) => ({
        bucket: `2026-05-16T0${index}:00:00Z`, label: String(index), jobs_failed,
        jobs_created: 10, jobs_succeeded: 5, runs_created: 0, runs_failed: 0, runs_succeeded: 0
      }))
    };
    vi.mocked(api.dashboard)
      .mockResolvedValueOnce({ ...dashboardFixture, stats })
      .mockResolvedValueOnce({ ...dashboardFixture, stats: { ...stats, selected_range: 'all' } });
    const { container, getByRole, findByText } = await renderDashboard();
    const failures = (await findByText('Failed documents')).closest('.kpi-tile');
    expect(failures?.querySelector('strong')).toHaveTextContent('3');
    expect(failures?.querySelector('.delta')).toBeNull();
    expect(container.querySelector('.job-failure-summary')).toHaveTextContent('Jobs failed 9');
    expect(container.querySelector('.job-failure-summary .delta')).toHaveTextContent('-6 vs previous');
    fireEvent.click(getByRole('button', { name: 'All' }));
    await waitFor(() => expect(container.querySelector('.job-failure-summary')).toHaveTextContent('Jobs failed 9'));
    expect(container.querySelector('.job-failure-summary .delta, .kpi-grid .delta')).toBeNull();
  });

  it('does not present the last range as the new range when loading fails', async () => {
    const { findByText, container, getByRole } = await renderDashboard();
    await findByText('1,200');
    vi.mocked(api.dashboard).mockRejectedValueOnce(new Error('No data for this range'));
    const week = getByRole('button', { name: '7d' });
    fireEvent.click(week);
    expect(week).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(container.querySelector('.state-block')).toHaveTextContent(/out of date/i));
    expect(container.querySelector('.kpi-grid')).toBeNull();
    expect(container.querySelector('.health-score')).toBeNull();

    fireEvent.click(getByRole('button', { name: '24h' }));
    expect(await findByText('1,200')).toBeVisible();
  });

  it('shows the last job update rather than treating it as a start time', async () => {
    const job: DashboardLiveStatus['active_jobs'][number] = {
      id: 'job', run_id: 'run', trace_id: 'trace', paperless_document_id: 42, stage: 'ocr',
      status: 'running', attempts: 1, max_attempts: 3, updated_at: new Date(Date.now() - 120_000).toISOString()
    };
    vi.mocked(api.dashboardLive).mockResolvedValueOnce({
      ...liveFixture,
      active_jobs: [job],
      llm: { state: 'running', title: 'LLM processing active', description: '', last_event_at: job.updated_at },
      paperless: { state: 'error', title: 'Paperless', description: 'Sync incomplete', last_event_at: job.updated_at }
    });
    const { findByText, container } = await renderDashboard();
    expect(await findByText('OCR for document #42')).toBeVisible();
    expect(container.querySelector('.live-job time')).toHaveAttribute('datetime', job.updated_at);
    expect(container.querySelector('.live-job')).toHaveTextContent('Updated 2m ago');
    expect(await findByText('Sync incomplete')).toBeVisible();
  });

  it('has no axe violations once the fixture has loaded', async () => {
    const { container } = await renderDashboard();
    // Wait for the open-backlog number to settle so axe scans a stable tree.
    await waitFor(
      () => {
        expect(container.querySelector('.dashboard-page')).not.toBeNull();
      },
      { timeout: 5000 }
    );
    const results = await axe(container, {
      rules: {
        // The dashboard contains many landmarks/cards; we only want to flag the
        // critical interaction issues (labels, names, contrast handled in CSS test).
        region: { enabled: false },
        'color-contrast': { enabled: false }
      }
    });
    expect(results).toHaveNoViolations();
  });

  it('implements automatically activated keyboard tabs in the compact layout', async () => {
    useCompactLayout();
    const { container, findByRole, getByRole } = await renderDashboard();
    await findByRole('tablist');

    const analyticsTab = getByRole('tab', { name: 'Charts' });
    const liveTab = getByRole('tab', { name: 'Live' });
    const activityTab = getByRole('tab', { name: 'Activity' });
    const tabs = [analyticsTab, liveTab, activityTab];
    const analyticsPanel = container.querySelector<HTMLElement>('#dashboard-panel-analytics');
    const livePanel = container.querySelector<HTMLElement>('#dashboard-panel-live');
    const activityPanel = container.querySelector<HTMLElement>('#dashboard-panel-activity');

    expect(analyticsPanel).not.toBeNull();
    expect(livePanel).not.toBeNull();
    expect(activityPanel).not.toBeNull();
    expect(analyticsTab).toHaveAttribute('aria-controls', 'dashboard-panel-analytics');
    expect(liveTab).toHaveAttribute('aria-controls', 'dashboard-panel-live');
    expect(activityTab).toHaveAttribute('aria-controls', 'dashboard-panel-activity');
    expect(analyticsPanel).toHaveAttribute('aria-labelledby', 'dashboard-tab-analytics');
    expect(livePanel).toHaveAttribute('aria-labelledby', 'dashboard-tab-live');
    expect(activityPanel).toHaveAttribute('aria-labelledby', 'dashboard-tab-activity');
    expect(tabs.filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
    expect(analyticsTab).toHaveAttribute('tabindex', '0');
    expect(liveTab).toHaveAttribute('tabindex', '-1');
    expect(activityTab).toHaveAttribute('tabindex', '-1');
    expect(analyticsPanel).not.toHaveAttribute('hidden');
    expect(analyticsPanel).toHaveAttribute('tabindex', '0');
    expect(livePanel).toHaveAttribute('hidden');
    expect(livePanel).not.toHaveAttribute('tabindex');
    expect(activityPanel).toHaveAttribute('hidden');
    expect(activityPanel).not.toHaveAttribute('tabindex');

    analyticsTab.focus();
    fireEvent.keyDown(analyticsTab, { key: 'ArrowRight' });
    expect(liveTab).toHaveFocus();
    expect(liveTab).toHaveAttribute('aria-selected', 'true');
    expect(livePanel).not.toHaveAttribute('hidden');
    expect(livePanel).toHaveAttribute('tabindex', '0');
    expect(analyticsPanel).toHaveAttribute('hidden');
    expect(analyticsPanel).not.toHaveAttribute('tabindex');

    fireEvent.keyDown(liveTab, { key: 'ArrowRight' });
    expect(activityTab).toHaveFocus();
    expect(activityTab).toHaveAttribute('aria-selected', 'true');
    expect(activityTab).toHaveAttribute('tabindex', '0');
    expect(activityPanel).not.toHaveAttribute('hidden');
    expect(tabs.filter((tab) => tab.tabIndex === 0)).toHaveLength(1);

    fireEvent.keyDown(activityTab, { key: 'ArrowRight' });
    expect(analyticsTab).toHaveFocus();
    expect(analyticsTab).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(analyticsTab, { key: 'ArrowLeft' });
    expect(activityTab).toHaveFocus();
    expect(activityPanel).not.toHaveAttribute('hidden');

    fireEvent.keyDown(activityTab, { key: 'Home' });
    expect(analyticsTab).toHaveFocus();

    fireEvent.keyDown(analyticsTab, { key: 'End' });
    expect(activityTab).toHaveFocus();

    fireEvent.keyDown(activityTab, { key: 'Home' });
    expect(analyticsTab).toHaveFocus();
    expect(analyticsPanel).not.toHaveAttribute('hidden');
    expect(activityPanel).toHaveAttribute('hidden');
  });

  it('has no axe violations in the compact tab interface', async () => {
    useCompactLayout();
    const { container, findByRole } = await renderDashboard();
    await findByRole('tablist');

    const results = await axe(container, {
      rules: {
        region: { enabled: false },
        'color-contrast': { enabled: false }
      }
    });
    expect(results).toHaveNoViolations();
  });
});

describe('cost estimates', () => {
  afterEach(cleanup);

  it('keeps priced zeroes visible and explains exclusions without charging them as zero', () => {
    const row = { model: 'model', input_tokens: 50, output_tokens: 20, request_count: 2, sparkline: [0] };
    const stats = { ...dashboardFixture.stats, kpis: { ...dashboardFixture.stats.kpis, cost_in_range_usd: 0 },
      cost_breakdown_by_provider: [
        { ...row, provider: 'Local', cost_usd: 0 },
        { ...row, provider: 'Unconfigured', cost_usd: null }
      ]
    };
    window.localStorage.setItem('paperless-archivist.ui-locale', 'en');
    const view = render(<I18nProvider><CostPanel stats={stats} range="24h" /></I18nProvider>);
    expect(view.getByText('Local / model')).toBeVisible();
    expect(view.queryByText('Unconfigured / model')).toBeNull();
    expect(view.getByText(/Requests without token prices \(2\)/)).toBeVisible();
    expect(view.getAllByText('$0.00').length).toBeGreaterThanOrEqual(2);
    expect(view.queryByText(/No billable usage/)).toBeNull();
  });
});

describe('dashboard metric labels', () => {
  it('only shows 100% when the last document is complete, and no ratio for an empty archive', () => {
    const view = (complete: number, total = 1200) => (
      <I18nProvider>
        <KpiRow stats={dashboardFixture.stats} counts={{ ...dashboardFixture.counts, total_documents: total, complete }} range="24h" />
      </I18nProvider>
    );
    const { container, rerender } = render(view(1199));
    const ring = container.querySelector('.completion-ring');
    expect(ring).toHaveTextContent('<100%');
    rerender(view(1200));
    expect(ring).toHaveTextContent(/Completion 100%$/);
    rerender(view(0, 0));
    expect(ring).not.toHaveTextContent('%');
  });

  it('describes latency using the actual request average and exposes column sort direction', () => {
    const usage = [{
      provider: 'Test', model: 'small', stage: 'metadata', request_count: 5,
      avg_duration_ms: 4360, p95_duration_ms: 7000, latency_history: [3700, null, 7000],
      input_tokens: 100, output_tokens: 50, feedback_count: 0, positive_feedback: 0, negative_feedback: 0
    }];
    const { getByRole } = render(<I18nProvider><ProviderTable usage={usage} /></I18nProvider>);
    const chart = getByRole('img', { name: /^Avg: 4\.4\ss$/ });
    expect(chart.title).toBe(chart.getAttribute('aria-label'));
    const requests = getByRole('columnheader', { name: 'Requests' });
    expect(requests).toHaveAttribute('aria-sort', 'descending');
    fireEvent.click(getByRole('button', { name: 'Requests' }));
    expect(requests).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(getByRole('button', { name: 'Avg' }));
    expect(requests).not.toHaveAttribute('aria-sort');
    expect(getByRole('columnheader', { name: 'Avg' })).toHaveAttribute('aria-sort', 'descending');
  });
});
