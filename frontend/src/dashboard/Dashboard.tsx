import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useDashboardLive, useDashboardStats, useMediaQuery } from './hooks';
import { RefreshCw, Settings, WifiOff } from 'lucide-react';
import {
  api,
  ApiError,
  CompletionTagReconcileResult,
  DashboardRange,
  NeedsAttentionItem,
  PaperlessConsistencyResult,
  ProcessingMode,
  type RuntimeSettings
} from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { Button, PageHeader, run } from '../lib/ui';
import { useConfirm } from '../lib/ConfirmDialog';
import { WorkflowConfirmation } from '../lib/WorkflowConfirmation';
import { workflowModeLabel, workflowStages } from '../lib/workflow';
import { BatchConfirmation, type BatchAction } from './BatchConfirmation';
import { ErrorBoundary } from '../lib/ErrorBoundary';
import { defaultDashboardRanges, computeHealthScore } from './helpers';
import { AlertsBar } from './AlertsBar';
import { BudgetAlert } from './BudgetAlert';
import { HealthBadge } from './HealthBadge';
import { LoadingState } from '../lib/states';
import { OperationsStrip } from './OperationsStrip';
import { MaintenanceDrawer } from './MaintenanceDrawer';
import { KpiRow } from './KpiRow';
import { TrendCharts } from './TrendCharts';
import { LiveProcessingPanel } from './LiveProcessingPanel';
import { ActivityTimeline } from './ActivityTimeline';
import { CostPanel } from './CostPanel';
import { ProviderTable } from './ProviderTable';

// Re-exported from the pure helpers module so the public test surface
// (Dashboard.helpers.test.ts) and any external importer keep `computeHealthScore`
// available from this entry point.
export { computeHealthScore } from './helpers';

type DashboardTab = 'analytics' | 'live' | 'activity';

const dashboardTabOrder: DashboardTab[] = ['analytics', 'live', 'activity'];
const dashboardTabId = (tab: DashboardTab) => `dashboard-tab-${tab}`;
const dashboardPanelId = (tab: DashboardTab) => `dashboard-panel-${tab}`;

export function Dashboard({
  setError,
  setSuccess,
  canManageSettings,
  permissions,
  onNavigate
}: {
  setError: (error: string | null) => void;
  setSuccess: (message: string | null) => void;
  canManageSettings: boolean;
  permissions: import('../api/client').Permissions;
  /**
   * Optional callback for cross-tab navigation. Used by the
   * "Fehler untersuchen" alert action so it can switch to the
   * Inventory tab with `has_error=true` pre-applied in the URL.
   * When omitted, the alert action is a no-op for that kind.
   */
  onNavigate?: (tab: string, queryString?: string) => void;
}) {
  // Recovery visibility/actions are gated on permissions, not the admin role,
  // so that any caller the server lets read/write runs gets the matching UI.
  // See issue #98.
  const canReadRuns = permissions.read_runs;
  const canWriteRuns = permissions.write_runs;
  const { t, formatNumber, formatPercent } = useI18n();
  const [range, setRange] = useState<DashboardRange>(() => {
    if (typeof window === 'undefined') return '24h';
    const stored = window.localStorage.getItem('dashboard.range');
    const valid: DashboardRange[] = ['24h', '7d', '30d', '90d', '12m', 'all'];
    if (stored && (valid as string[]).includes(stored)) return stored as DashboardRange;
    return '24h';
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem('dashboard.range', range);
  }, [range]);
  const [busy, setBusy] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [workflowPrompt, setWorkflowPrompt] = useState<'enable' | 'resume' | null>(null);
  const [batchPrompt, setBatchPrompt] = useState<BatchAction | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [paperlessToolsBusy, setPaperlessToolsBusy] = useState(false);
  const [fieldsStale, setFieldsStale] = useState(false);
  const [consistency, setConsistency] = useState<PaperlessConsistencyResult | null>(null);
  const [reconcile, setReconcile] = useState<CompletionTagReconcileResult | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem('dashboard.drawer_open') === 'true';
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem('dashboard.drawer_open', String(drawerOpen));
  }, [drawerOpen]);

  const { stats: snapshot, counts, lastLoadedAt, budget, reload: load, health: statsHealth } = useDashboardStats(range);
  // A range switch can still have a pending (or failed) fetch. Never put
  // the old period's figures under the newly selected period.
  const waitingForRange = !lastLoadedAt || (snapshot != null && snapshot.selected_range !== range);
  const stats = waitingForRange ? null : snapshot;
  const {
    live, recovery, reload: loadLive, reloadRecovery: loadRecovery, setLive, health: liveHealth, recoveryHealth
  } = useDashboardLive(canReadRuns);
  // #427: background polls report failures here (inline indicator), not via
  // the global error banner.
  const pollStale = liveHealth.stale || statsHealth.stale;
  const { confirm, dialog: confirmDialog } = useConfirm();
  const compactLayout = useMediaQuery('(max-width: 1100px)');
  const [activeTab, setActiveTab] = useState<DashboardTab>('analytics');
  const tabRefs = useRef<Record<DashboardTab, HTMLButtonElement | null>>({
    analytics: null,
    live: null,
    activity: null
  });

  // This is the WAI-ARIA automatic-activation model: keyboard navigation moves
  // focus and activates the corresponding panel in the same interaction.
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentTab: DashboardTab) => {
    const currentIndex = dashboardTabOrder.indexOf(currentTab);
    let nextTab: DashboardTab | null = null;
    if (event.key === 'ArrowRight') {
      nextTab = dashboardTabOrder[(currentIndex + 1) % dashboardTabOrder.length];
    } else if (event.key === 'ArrowLeft') {
      nextTab = dashboardTabOrder[(currentIndex - 1 + dashboardTabOrder.length) % dashboardTabOrder.length];
    } else if (event.key === 'Home') {
      nextTab = dashboardTabOrder[0];
    } else if (event.key === 'End') {
      nextTab = dashboardTabOrder[dashboardTabOrder.length - 1];
    }
    if (!nextTab) return;

    event.preventDefault();
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const changeWorkflow = (save: () => Promise<RuntimeSettings>) => {
    void run(setModeBusy, setError, async () => {
      try {
        const { revision, workflow } = await save();
        const stages = workflowStages(workflow.enabled_stages);
        setLive((current) => current && {
          ...current,
          workflow_revision: revision,
          workflow_mode: workflow.mode,
          enabled_stages: stages,
          autopilot_enabled: stages.length > 0 && workflow.mode !== 'manual_review' && !workflow.paused &&
            (current.workflow_safety.hourly_remaining ?? 1) > 0 &&
            (current.workflow_safety.daily_remaining ?? 1) > 0,
          workflow_safety: {
            ...current.workflow_safety,
            paused: workflow.paused,
            dry_run: workflow.dry_run,
            hourly_document_limit: workflow.hourly_document_limit,
            daily_document_limit: workflow.daily_document_limit
          }
        });
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409)) throw error;
        setError(t('dashboard.workflow.changed'));
      }
      // A failed follow-up poll makes the status stale. It must not present
      // a committed setting as a failed save or obscure a revision conflict.
      await loadLive().catch(() => undefined);
    }, t);
  };
  const changeMode = (mode: ProcessingMode, revision = live?.workflow_revision) =>
    changeWorkflow(() => api.updateWorkflowMode(mode, revision));
  const changePause = (paused: boolean, revision = live?.workflow_revision) =>
    changeWorkflow(() => api.updateWorkflowControls({ paused, expected_revision: revision }));
  const recoverStaleLeases = async () => {
    const { summary } = await api.recoverStaleLeases(recovery?.older_than_seconds ?? 600);
    setSuccess(t('dashboard.recovery.leases_done', { count: formatNumber(summary.stale_leases_requeued) }));
    await Promise.allSettled([loadLive(), loadRecovery()]);
  };
  const recoverStuckRuns = async () => {
    const { summary } = await api.recoverStuckRuns(recovery?.older_than_seconds ?? 600);
    setSuccess(t('dashboard.recovery.runs_done', {
      completed: formatNumber(summary.stuck_runs_completed), failed: formatNumber(summary.stuck_runs_failed)
    }));
    await Promise.allSettled([load(), loadLive(), loadRecovery()]);
  };
  const unblockBlockedJobs = async () => {
    const summary = await api.unblockJobs({ clear_provider_cooldowns: false });
    // Positive outcome: surface via the success banner, not the error banner
    // (issue #228).
    setSuccess(
      t('dashboard.alert.unblock_success', {
        predecessors: formatNumber(summary.predecessors_requeued),
        runs: formatNumber(summary.runs_unblocked),
      })
    );
    await Promise.allSettled([load(), loadLive()]);
  };
  const clearProviderCooldowns = async () => {
    const result = await api.clearProviderCooldown();
    setSuccess(
      t('dashboard.alert.cooldown_cleared', {
        count: formatNumber(result.cleared),
        released: formatNumber(result.released)
      })
    );
    await loadLive().catch(() => undefined);
  };
  const releaseScheduledRetries = async () => {
    const result = await api.releaseScheduledRetries();
    setSuccess(
      t('dashboard.alert.scheduled_released', { count: formatNumber(result.released) })
    );
    await Promise.allSettled([load(), loadLive()]);
  };
  const checkPaperlessConsistency = async () => {
    const result = await api.paperlessConsistency();
    setConsistency(result);
  };
  const syncPaperless = async () => {
    const result = await api.syncPaperless();
    setConsistency(null);
    setReconcile(null);
    setFieldsStale(result.custom_fields_synced === false);
    const message = typeof result.documents === 'number'
      ? t('dashboard.sync.done', { count: formatNumber(result.documents) }) : '';
    if (result.custom_fields_synced === false) {
      setError([message, t('dashboard.sync.partial')].filter(Boolean).join(' '));
    } else if (message) {
      setSuccess(message);
    }
  };
  const reconcileCompletionTags = async (dryRun: boolean) => {
    const documentIds = !dryRun && reconcile?.dry_run
      ? reconcile.planned.map((item) => item.paperless_document_id)
      : undefined;
    const result = await api.reconcileCompletionTags({
      dry_run: dryRun,
      document_ids: documentIds
    });
    setReconcile(result);
    await Promise.allSettled([load(), loadLive()]);
  };

  // Wire the stage-matrix stage names to cross-tab navigation. When no
  // `onNavigate` is provided the matrix renders plain labels instead of dead
  // links (issue #230). Map the stage to the inventory status filter the
  // Inventory page actually parses — `?stage=` was never read, so the link
  // opened an unfiltered list (#267). Pre-select the actionable statuses
  // (in-flight or stuck at that stage).
  const handleStageSelect = useMemo(
    () =>
      onNavigate
        ? (stage: string) => {
            const statusKey =
              stage === 'ocr' ? 'ocr_status' : stage === 'metadata' ? 'metadata_status' : null;
            const search = statusKey
              ? `?${statusKey}=queued,running,failed,waiting_review`
              : '';
            onNavigate('inventory', search);
          }
        : undefined,
    [onNavigate]
  );

  const healthScore = pollStale || !stats || !live ? null : computeHealthScore(stats, live);

  // #417: actions that queue work in bulk, write to Paperless or hand control
  // to the autopilot ask first, stating count and scope.
  // Background refresh after a queue action: a failure only marks the stats stale.
  const refreshStatsQuietly = () => load().catch(() => undefined);
  const queueBatch = (revision: string) => {
    if (!batchPrompt) return;
    setBatchPrompt(null);
    void run(setBusy, setError, async () => {
      try {
        if (batchPrompt === 'failed') {
          const { created, reused } = await api.rerunFailed(revision);
          setSuccess(t('inventory.rerun_done', { count: formatNumber(created), reused: formatNumber(reused) }));
        } else {
          const queue = batchPrompt === 'missing_ocr' ? api.queueOcr : api.queueFull;
          const { queued } = await queue(revision);
          setSuccess(t('dashboard.action.queued', { count: formatNumber(queued) }));
        }
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409)) throw error;
        setError(t('dashboard.workflow.changed'));
        await loadLive().catch(() => undefined);
      }
    }, t).then(refreshStatsQuietly);
  };
  const confirmThen = async (options: Parameters<typeof confirm>[0], action: () => void) => {
    if (await confirm(options)) action();
  };
  const requestModeChange = (mode: ProcessingMode) => {
    if (mode === 'full_auto') {
      setWorkflowPrompt('enable');
      return;
    }
    const apply = () => changeMode(mode);
    if (mode === 'manual_review') {
      apply();
      return;
    }
    void confirmThen(
      {
        title: t('dashboard.confirm.mode.title', { mode: workflowModeLabel(mode, t) }),
        description: t('dashboard.confirm.mode.auto_select_description'),
        confirmLabel: t('dashboard.confirm.mode.confirm'),
        details: t('dashboard.confirm.mode.backlog', { count: formatNumber(counts.total_documents - counts.complete) })
      },
      apply
    );
  };
  const requestPauseChange = (paused: boolean) => {
    if (!paused && live?.workflow_mode === 'full_auto') {
      setWorkflowPrompt('resume');
      return;
    }
    changePause(paused);
  };
  const confirmWorkflow = (revision?: string) => {
    const action = workflowPrompt;
    setWorkflowPrompt(null);
    if (action === 'enable') changeMode('full_auto', revision);
    if (action === 'resume') changePause(false, revision);
  };

  const requestApplyReconcile = () => {
    const planned = reconcile?.dry_run ? reconcile.planned.length : 0;
    void confirmThen(
      {
        title: t('dashboard.confirm.reconcile.title', { count: formatNumber(planned) }),
        description: t('dashboard.confirm.reconcile.description', { count: formatNumber(planned) }),
        confirmLabel: t('dashboard.paperless_tools.apply')
      },
      () => void run(setPaperlessToolsBusy, setError, () => reconcileCompletionTags(false), t)
    );
  };

  const onAlertAction = (item: NeedsAttentionItem) => {
    // Navigation-only alerts: never require WriteRuns, just hop to the
    // relevant tab. Backend kinds come from needs_attention_items in
    // archivist-db (provider_error, dry_run_active, quota_low).
    if (item.kind === 'blocked_jobs' && item.action_key === 'dashboard.alerts.action.open_reviews') {
      if (onNavigate) onNavigate('reviews');
      else setError(t('dashboard.alert.navigate_unavailable'));
      return;
    }
    if (item.kind === 'provider_error') {
      if (onNavigate) {
        onNavigate('inventory', '?has_error=true');
      } else {
        setError(t('dashboard.alert.navigate_unavailable'));
      }
      return;
    }
    if (item.kind === 'dry_run_active' || item.kind === 'quota_low') {
      if (onNavigate) {
        onNavigate('settings');
      } else {
        setError(t('dashboard.alert.navigate_unavailable'));
      }
      return;
    }
    // Recovery actions (stuck_runs, stale_leases) hit privileged write
    // endpoints — surface a clear error when the user lacks WriteRuns
    // instead of silently no-oping (v1.5.16 fix).
    if (!canWriteRuns) {
      setError(t('dashboard.alert.permission_denied'));
      return;
    }
    switch (item.kind) {
      case 'stuck_runs':
        void run(setRecoveryBusy, setError, recoverStuckRuns, t);
        break;
      case 'stale_leases':
        void run(setRecoveryBusy, setError, recoverStaleLeases, t);
        break;
      case 'blocked_jobs':
        void run(setRecoveryBusy, setError, unblockBlockedJobs, t);
        break;
      case 'provider_cooldown':
        void confirmThen(
          {
            title: t('dashboard.alerts.action.clear_provider_cooldown'),
            description: t('dashboard.alerts.clear_all'),
            confirmLabel: t('dashboard.alerts.action.clear_provider_cooldown')
          },
          () => void run(setRecoveryBusy, setError, clearProviderCooldowns, t)
        );
        break;
      default:
        setError(t('dashboard.alert.unknown_kind', { kind: item.kind }));
        break;
    }
  };

  const livePlaceholder = liveHealth.stale
    ? <div className="state-block" role="status">{t('dashboard.live.unavailable')}</div>
    : <LoadingState label={t('dashboard.service.loading')} />;

  return (
    <section className="page dashboard-page">
      <div className="dashboard-heading">
        <div className="dashboard-heading-main">
          <PageHeader title={t('dashboard.title')} />
          {pollStale && (live || lastLoadedAt) && (
            <span role="status" className="live-poll-indicator">
              <WifiOff size={14} aria-hidden="true" /> {t('dashboard.poll.stale')}
            </span>
          )}
        </div>
        <div className="dashboard-heading-actions">
          <div className="range-tabs" role="group" aria-label={t('dashboard.range_label')}>
            {(snapshot?.available_ranges.length ? snapshot.available_ranges : defaultDashboardRanges).map((option) => (
              <button
                key={option.key}
                type="button"
                className={range === option.key ? 'active' : ''}
                title={t(`stats.range.${option.key}`)}
                aria-pressed={range === option.key}
                onClick={() => setRange(option.key)}
              >
                {t(`dashboard.range.${option.key}`)}
              </button>
            ))}
          </div>
          <Button
            type="button"
            variant="primary"
            icon={<RefreshCw size={16} />}
            disabled={busy}
            onClick={() => void run(setBusy, setError, async () => Promise.all([load(), loadLive()]), t)}
          >
            {busy ? t('generic.refreshing') : t('generic.refresh')}
          </Button>
          {canManageSettings && (
            <Button
              type="button"
              variant="secondary"
              className="drawer-toggle"
              icon={<Settings size={16} />}
              onClick={() => setDrawerOpen((open) => !open)}
              aria-expanded={drawerOpen}
            >
              {t('dashboard.maintenance.toggle')}
            </Button>
          )}
        </div>
        <HealthBadge
          score={healthScore}
          generatedAt={stats?.generated_at ?? lastLoadedAt}
          lastLoadedAt={lastLoadedAt}
          stale={pollStale}
        />
      </div>

      <section className="dash-tier">
        <h3 className="sr-only">{t('dashboard.tier.overview')}</h3>
        <AlertsBar items={live?.needs_attention ?? []} busy={recoveryBusy} onAction={onAlertAction} />
        <BudgetAlert budget={budget} />

        {waitingForRange ? (
          <div className="state-block" role="status">{t(statsHealth.stale ? 'dashboard.poll.stale' : 'stats.loading')}</div>
        ) : (
          <KpiRow stats={stats} counts={counts} range={range} />
        )}
      </section>

      <section className="dash-tier">
        <h3 className="sr-only">{t('dashboard.tier.control')}</h3>
        {live ? (
          <OperationsStrip
            live={live}
            modeBusy={modeBusy}
            canManageSettings={canManageSettings}
            onModeChange={requestModeChange}
            onPauseChange={requestPauseChange}
          />
        ) : !waitingForRange && livePlaceholder}

        {canManageSettings && (
          <MaintenanceDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            recovery={recovery}
            recoveryStale={recoveryHealth.stale}
            consistency={consistency}
            reconcile={reconcile}
            recoveryBusy={recoveryBusy}
            maintenanceBusy={paperlessToolsBusy || busy}
            fieldsStale={fieldsStale}
            onRefreshRecovery={() => void run(setRecoveryBusy, setError, loadRecovery, t)}
            onRecoverLeases={() => void run(setRecoveryBusy, setError, recoverStaleLeases, t)}
            onRecoverRuns={() => void run(setRecoveryBusy, setError, recoverStuckRuns, t)}
            onReleaseScheduled={() => void confirmThen(
              {
                title: t('dashboard.recovery.release_scheduled'),
                description: t('dashboard.alerts.release_all'),
                confirmLabel: t('dashboard.recovery.release_scheduled')
              },
              () => void run(setRecoveryBusy, setError, releaseScheduledRetries, t)
            )}
            onCheckConsistency={() => void run(setPaperlessToolsBusy, setError, checkPaperlessConsistency, t)}
            onDryRunReconcile={() => void run(setPaperlessToolsBusy, setError, () => reconcileCompletionTags(true), t)}
            onApplyReconcile={requestApplyReconcile}
            queueBusy={busy || paperlessToolsBusy}
            pipelineDisabled={live?.enabled_stages?.length === 0}
            onQueueSync={() => void run(setBusy, setError, syncPaperless, t).then(refreshStatsQuietly)}
            onQueueOcr={() => setBatchPrompt('missing_ocr')}
            onQueueFull={() => setBatchPrompt('full')}
            onRerunFailed={() => setBatchPrompt('failed')}
          />
        )}
      </section>

      {!waitingForRange && (
        <section className="dash-tier">
          <h3 className="dash-tier-label">{t('dashboard.tier.analytics')}</h3>
          {compactLayout && (
            <div className="dashboard-tabs" role="tablist" aria-label={t('dashboard.title')}>
              {dashboardTabOrder.map((tab) => (
                <button
                  key={tab}
                  id={dashboardTabId(tab)}
                  type="button"
                  role="tab"
                  aria-controls={dashboardPanelId(tab)}
                  aria-selected={activeTab === tab}
                  tabIndex={activeTab === tab ? 0 : -1}
                  className={activeTab === tab ? 'active' : ''}
                  ref={(element) => {
                    tabRefs.current[tab] = element;
                  }}
                  onClick={() => setActiveTab(tab)}
                  onKeyDown={(event) => handleTabKeyDown(event, tab)}
                >
                  {t(`dashboard.tab.${tab}`)}
                </button>
              ))}
            </div>
          )}

          <ErrorBoundary>
            <div className={`dashboard-ops-grid${compactLayout ? ' is-compact' : ''}`}>
              <TrendCharts
                stats={stats}
                range={range}
                compactLayout={compactLayout}
                activeTab={activeTab}
                onStageSelect={handleStageSelect}
              />
              <div
                id={compactLayout ? dashboardPanelId('live') : undefined}
                className={compactLayout && activeTab !== 'live' ? 'is-hidden' : ''}
                role={compactLayout ? 'tabpanel' : undefined}
                aria-labelledby={compactLayout ? dashboardTabId('live') : undefined}
                hidden={compactLayout && activeTab !== 'live'}
                tabIndex={compactLayout && activeTab === 'live' ? 0 : undefined}
              >
                {live ? <LiveProcessingPanel live={live} /> : livePlaceholder}
              </div>
            </div>
          </ErrorBoundary>

          <div
            id={compactLayout ? dashboardPanelId('activity') : undefined}
            className={compactLayout && activeTab !== 'activity' ? 'is-hidden' : ''}
            role={compactLayout ? 'tabpanel' : undefined}
            aria-labelledby={compactLayout ? dashboardTabId('activity') : undefined}
            hidden={compactLayout && activeTab !== 'activity'}
            tabIndex={compactLayout && activeTab === 'activity' ? 0 : undefined}
          >
            {live ? <ActivityTimeline live={live} /> : livePlaceholder}
          </div>

          <div className="quality-strip">
            <div className="card card--compact">
              <span>{t('dashboard.quality.review_decisions')}</span>
              <strong>{formatNumber(stats?.quality.review_decisions ?? 0)}</strong>
            </div>
            <div className="card card--compact">
              <span>{t('dashboard.quality.acceptance')}</span>
              <strong>{stats?.quality.acceptance_rate == null ? '-' : formatPercent(stats.quality.acceptance_rate)}</strong>
            </div>
            <div className="card card--compact">
              <span>{t('dashboard.quality.edited')}</span>
              <strong>{formatNumber(stats?.quality.review_edited ?? 0)}</strong>
            </div>
            <div className="card card--compact">
              <span>{t('dashboard.quality.rejected')}</span>
              <strong>{formatNumber(stats?.quality.review_rejected ?? 0)}</strong>
            </div>
            <div className="card card--compact">
              <span>{t('dashboard.quality.uncertainty')}</span>
              <strong>{formatNumber(stats?.quality.uncertainty_reviews ?? 0)}</strong>
            </div>
          </div>

          <CostPanel stats={stats} range={range} />

          <ProviderTable usage={stats?.provider_usage ?? []} />
        </section>
      )}
      {confirmDialog}
      {batchPrompt && (
        <BatchConfirmation
          action={batchPrompt}
          onConfirm={queueBatch}
          onCancel={() => setBatchPrompt(null)}
        />
      )}
      {workflowPrompt && live && (
        <WorkflowConfirmation
          action={workflowPrompt}
          current={live.workflow_safety}
          backlog={counts.total_documents - counts.complete}
          onConfirm={confirmWorkflow}
          onCancel={() => setWorkflowPrompt(null)}
        />
      )}
    </section>
  );
}
