import type { ReactNode } from 'react';
import { Activity, AlertTriangle, Check, Database, ListChecks, Pause, Play, Workflow } from 'lucide-react';
import { DashboardLiveStatus, ProcessingMode } from '../api/client';
import { stageLabel } from '../lib/format';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { Status } from '../lib/ui';
import { workflowModeDescription, workflowModeOptions, workflowStageLabel } from '../lib/workflow';

function QuotaBar({
  label,
  remaining,
  limit
}: {
  label: string;
  remaining: number | null | undefined;
  limit: number | null | undefined;
}) {
  const { t, formatNumber } = useI18n();
  if (!limit || limit <= 0) {
    return (
      <div className="quota-bar unlimited">
        <span>{label}</span>
        <em>{t('dashboard.workflow.quota_unlimited')}</em>
      </div>
    );
  }
  if (remaining == null) {
    return <div className="quota-bar unlimited"><span>{label}</span><em>–</em></div>;
  }
  const used = Math.min(limit, Math.max(0, limit - remaining));
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const tone = pct >= 90 ? 'danger' : pct >= 70 ? 'warning' : 'success';
  return (
    <div className={`quota-bar ${tone}`}>
      <header>
        <span>{label}</span>
        <em>{t('dashboard.workflow.quota_used', { used: formatNumber(used), limit: formatNumber(limit) })}</em>
      </header>
      <div className="quota-track" role="progressbar" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit}>
        <div className="quota-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function AutoProcessingCard({
  mode,
  stages,
  safety,
  nextSelectorScanAt,
  busy,
  canToggle,
  onModeChange,
  onPauseChange
}: {
  mode: ProcessingMode;
  stages?: DashboardLiveStatus['enabled_stages'];
  safety?: DashboardLiveStatus['workflow_safety'] | null;
  nextSelectorScanAt?: string | null;
  busy: boolean;
  canToggle: boolean;
  onModeChange: (mode: ProcessingMode) => void;
  onPauseChange: (paused: boolean) => void;
}) {
  const { t, formatRelativeTime: formatRelative } = useI18n();
  const paused = safety?.paused ?? false;
  const dryRun = safety?.dry_run ?? false;
  const hasQuota = !!(safety?.hourly_document_limit || safety?.daily_document_limit);
  return (
    <section className="autopilot-card card">
      <header>
        <h3><Workflow size={18} aria-hidden="true" /> {t('dashboard.workflow.title')}</h3>
        <button
          type="button"
          disabled={busy || !canToggle}
          aria-pressed={paused}
          onClick={() => onPauseChange(!paused)}
        >
          {paused ? <Play size={15} /> : <Pause size={15} />}
          {paused ? t('dashboard.auto.resume') : t('dashboard.auto.pause')}
        </button>
      </header>
      <div className="mode-button-group" role="group" aria-label={t('dashboard.auto.processing_mode')}>
        {workflowModeOptions.map((option) => (
          <button
            key={option.value}
            className={mode === option.value ? 'active' : ''}
            type="button"
            disabled={busy || !canToggle || mode === option.value}
            aria-pressed={mode === option.value}
            onClick={() => onModeChange(option.value)}
            title={t(option.descriptionKey)}
          >
            {mode === option.value && <Check size={15} aria-hidden="true" />}
            {mode === option.value && busy ? t('dashboard.auto.updating') : t(option.labelKey)}
          </button>
        ))}
        {!canToggle && <small>{t('generic.admin_only')}</small>}
      </div>
      <div className="autopilot-body">
        <p>{stages?.length === 0 ? t('workflow.steps.none') : workflowModeDescription(mode, t, safety)}</p>
        {stages && stages.length > 0 && (
          <small>{t('workflow.steps.title')} · {workflowStageLabel(stages, t)}</small>
        )}
        {dryRun && (
          <div className="dry-run-banner" role="alert">
            <AlertTriangle size={16} />
            <div>
              <strong>{t('dashboard.workflow.dry_run_banner_title')}</strong>
              <span>{t('dashboard.workflow.dry_run_banner_body')}</span>
            </div>
          </div>
        )}
        {hasQuota && (
          <div className="quota-bars">
            <QuotaBar
              label={t('dashboard.workflow.hourly_quota')}
              remaining={safety?.hourly_remaining}
              limit={safety?.hourly_document_limit}
            />
            <QuotaBar
              label={t('dashboard.workflow.daily_quota')}
              remaining={safety?.daily_remaining}
              limit={safety?.daily_document_limit}
            />
          </div>
        )}
        {nextSelectorScanAt && (
          <small>{t('dashboard.auto.next_scan', { time: formatRelative(nextSelectorScanAt) })}</small>
        )}
      </div>
    </section>
  );
}

type Service = 'selector' | 'llm' | 'paperless';

function serviceDescription(service: Service, live: DashboardLiveStatus, t: TFunction) {
  const status = live[service];
  if (service === 'selector') {
    switch (status.state) {
      case 'disabled': return t('workflow.steps.none');
      case 'paused': return t('dashboard.service.selector_paused');
      case 'idle': return t('dashboard.service.selector_manual');
      case 'limited': return t('dashboard.service.selector_limited');
      case 'dry_run': return t('dashboard.service.selector_dry_run');
      case 'running': return t('dashboard.service.selector_ready');
    }
  } else if (status.state === 'running') {
    const job = live.active_jobs.find((job) => job.status === 'running');
    if (job) return t('dashboard.service.document', { id: job.paperless_document_id, stage: stageLabel(job.stage, t) });
  } else if (status.state === 'idle') {
    const last = live.recent_llm_events[0];
    if (service === 'llm' && last) {
      return t('dashboard.service.llm_last', { provider: last.provider, model: last.model, stage: stageLabel(last.stage, t) });
    }
    // Paperless only returns the event name inside its status description.
    const event = status.description.match(/^Last Paperless action: (.+)\.$/)?.[1];
    if (service === 'paperless' && event) return t('dashboard.service.paperless_last', { event });
    if (!status.last_event_at) return t('dashboard.service.no_activity');
  }
  // Keep the server's original diagnostic for errors and unknown states.
  return status.description || status.title || t('dashboard.service.waiting');
}

function ServiceStatusCard({
  service,
  label,
  icon,
  live
}: {
  service: Service;
  label: string;
  icon: ReactNode;
  live: DashboardLiveStatus;
}) {
  const { t, formatRelativeTime } = useI18n();
  const status = live[service];
  return (
    <section className={`service-card ${status?.state ?? 'loading'}`}>
      <span className="service-icon" aria-hidden="true">{icon}</span>
      <div>
        <strong>{label}</strong>
        <p>{status ? serviceDescription(service, live, t) : t('dashboard.service.loading')}</p>
      </div>
      <div className="service-state">
        <Status value={status?.state ?? 'loading'} />
        {status?.last_event_at && <small>{formatRelativeTime(status.last_event_at)}</small>}
      </div>
    </section>
  );
}

export function OperationsStrip({
  live,
  modeBusy,
  canManageSettings,
  onModeChange,
  onPauseChange
}: {
  live: DashboardLiveStatus;
  modeBusy: boolean;
  canManageSettings: boolean;
  onModeChange: (mode: ProcessingMode) => void;
  onPauseChange: (paused: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="operations-strip">
      <AutoProcessingCard
        mode={live.workflow_mode ?? 'manual_review'}
        stages={live.enabled_stages}
        safety={live.workflow_safety}
        nextSelectorScanAt={live.next_selector_scan_at}
        busy={modeBusy}
        canToggle={canManageSettings}
        onModeChange={onModeChange}
        onPauseChange={onPauseChange}
      />
      <section className="services card">
        <h3>{t('dashboard.health.title')}</h3>
        <ServiceStatusCard label={t('dashboard.live.selector')} icon={<ListChecks size={18} />} service="selector" live={live} />
        <ServiceStatusCard label="LLM" icon={<Activity size={18} />} service="llm" live={live} />
        <ServiceStatusCard label="Paperless" icon={<Database size={18} />} service="paperless" live={live} />
      </section>
    </div>
  );
}
