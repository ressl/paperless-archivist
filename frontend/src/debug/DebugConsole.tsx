import { useEffect, useState } from 'react';
import { AlertTriangle, Pause, Play, RefreshCw } from 'lucide-react';
import { api, type AuditEvent, type DashboardLiveStatus } from '../api/client';
import { stageLabel } from '../lib/format';
import { useI18n } from '../i18n/I18nProvider';
import { ActionButton, Button, PageHeader, Status, localizedErrorMessage } from '../lib/ui';
import { ErrorState, LoadingState } from '../lib/states';
import { useResource } from '../lib/useResource';

const POLL_INTERVAL_MS = 2_500;
// LLM call durations as locale-aware seconds (en "1.23s", de "1,23 Sek."). (#434)
const SECONDS_FORMAT: Intl.NumberFormatOptions = {
  style: 'unit',
  unit: 'second',
  unitDisplay: 'narrow',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
};

function formatRelative(iso: string, t: ReturnType<typeof useI18n>['t']): string {
  const then = new Date(iso).getTime();
  const now = Date.now();
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return t('debug.ago_seconds', { value: seconds });
  if (seconds < 3600) return t('debug.ago_minutes', { value: Math.round(seconds / 60) });
  return t('debug.ago_hours', { value: Math.round(seconds / 3600) });
}

export function DebugConsole() {
  const { t, formatDateTime } = useI18n();
  const [paused, setPaused] = useState(false);
  // Keep the warning visible during automatic retries until a fresh snapshot arrives.
  const [pollError, setPollError] = useState<unknown>(null);
  const { data, loading, reload } = useResource(
    async (signal) => {
      const [live, audit] = await Promise.all([api.dashboardLive({ signal }), api.audit(50, { signal })]);
      return { live, audit: audit.items.slice(0, 50), refreshedAt: new Date().toISOString() };
    },
    [],
    { onError: setPollError, onSuccess: () => setPollError(null) }
  );

  // Poll only while the tab is visible (mirrors the dashboard's
  // useVisibleInterval): pause on hidden, force-refresh once on return.
  useEffect(() => {
    if (paused || loading) return;
    let timer: number | null = null;
    const start = () => {
      if (timer != null) return;
      timer = window.setInterval(() => {
        void reload();
      }, POLL_INTERVAL_MS);
    };
    const stop = () => {
      if (timer != null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const handleVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        void reload();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [paused, loading, reload]);

  let refreshLabel: string | null = null;
  if (paused) {
    refreshLabel = t('debug.paused_label');
  } else if (data) {
    refreshLabel = pollError != null
      ? t('dashboard.last_refresh', { time: formatDateTime(data.refreshedAt) })
      : t('debug.live_label', { value: formatRelative(data.refreshedAt, t) });
  }

  return (
    <section className="page debug-console">
      <PageHeader title={t('debug.title')}>
        <div className="toolbar">
          <ActionButton
            icon={<RefreshCw />}
            label={t('generic.reload')}
            busy={loading}
            onClick={reload}
          />
          <Button
            variant="ghost"
            icon={paused ? <Play size={16} /> : <Pause size={16} />}
            aria-pressed={paused}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? t('debug.resume') : t('debug.pause')}
          </Button>
          {refreshLabel && <small className="field-hint">{refreshLabel}</small>}
        </div>
      </PageHeader>

      {pollError != null && (
        <ErrorState title={t('debug.load_error')} detail={localizedErrorMessage(pollError, t)} />
      )}
      {!data && pollError == null && <LoadingState />}
      {data && <DebugTables live={data.live} audit={data.audit} />}
    </section>
  );
}

function DebugTables({ live, audit }: { live: DashboardLiveStatus; audit: AuditEvent[] }) {
  const { t, formatNumber } = useI18n();
  const { active_jobs: activeJobs, active_runs: activeRuns, recent_llm_events: llmEvents, recent_failures: failures } = live;

  return (
    <div className="debug-grid">
      <DebugPanel title={t('debug.active_jobs', { count: activeJobs.length })}>
        {activeJobs.length === 0 ? (
          <p className="field-hint">{t('debug.empty_active_jobs')}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('debug.col_document')}</th>
                <th>{t('debug.col_stage')}</th>
                <th>{t('debug.col_status')}</th>
                <th>{t('debug.col_attempts')}</th>
                <th>{t('debug.col_updated')}</th>
              </tr>
            </thead>
            <tbody>
              {activeJobs.map((job) => (
                <tr key={job.id}>
                  <td data-label={t('debug.col_document')}>{job.paperless_document_id}</td>
                  <td data-label={t('debug.col_stage')}>{stageLabel(job.stage, t)}</td>
                  <td data-label={t('debug.col_status')}><Status value={job.status} /></td>
                  <td data-label={t('debug.col_attempts')}>{job.attempts}/{job.max_attempts}</td>
                  <td data-label={t('debug.col_updated')}>{formatRelative(job.updated_at, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </DebugPanel>

      <DebugPanel title={t('debug.active_runs', { count: activeRuns.length })}>
        {activeRuns.length === 0 ? (
          <p className="field-hint">{t('debug.empty_active_runs')}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('debug.col_document')}</th>
                <th>{t('debug.col_status')}</th>
                <th>{t('debug.col_stages')}</th>
                <th>{t('debug.col_updated')}</th>
              </tr>
            </thead>
            <tbody>
              {activeRuns.map((run) => (
                <tr key={run.id}>
                  <td data-label={t('debug.col_document')}>{run.paperless_document_id}</td>
                  <td data-label={t('debug.col_status')}><Status value={run.status} /></td>
                  <td data-label={t('debug.col_stages')}>{run.stages.map((stage) => stageLabel(stage, t)).join(', ')}</td>
                  <td data-label={t('debug.col_updated')}>{formatRelative(run.updated_at, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </DebugPanel>

      <DebugPanel title={t('debug.recent_llm', { count: llmEvents.length })}>
        {llmEvents.length === 0 ? (
          <p className="field-hint">{t('debug.empty_llm')}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('debug.col_stage')}</th>
                <th>{t('debug.col_provider')}</th>
                <th>{t('debug.col_model')}</th>
                <th>{t('debug.col_duration')}</th>
                <th>{t('debug.col_created')}</th>
              </tr>
            </thead>
            <tbody>
              {llmEvents.map((ev) => (
                <tr key={ev.id}>
                  <td data-label={t('debug.col_stage')}>{stageLabel(ev.stage, t)}</td>
                  <td data-label={t('debug.col_provider')}>{ev.provider}</td>
                  <td data-label={t('debug.col_model')}>{ev.model}</td>
                  <td data-label={t('debug.col_duration')}>{ev.duration_ms != null ? formatNumber(ev.duration_ms / 1000, SECONDS_FORMAT) : '-'}</td>
                  <td data-label={t('debug.col_created')}>{formatRelative(ev.created_at, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </DebugPanel>

      <DebugPanel title={t('debug.recent_failures', { count: failures.length })}>
        {failures.length === 0 ? (
          <p className="field-hint">{t('debug.empty_failures')}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('debug.col_document')}</th>
                <th>{t('debug.col_stage')}</th>
                <th>{t('debug.col_kind')}</th>
                <th>{t('debug.col_error')}</th>
                <th>{t('debug.col_updated')}</th>
              </tr>
            </thead>
            <tbody>
              {failures.map((f) => (
                <tr key={f.id}>
                  <td data-label={t('debug.col_document')}>{f.paperless_document_id}</td>
                  <td data-label={t('debug.col_stage')}>{stageLabel(f.stage, t)}</td>
                  <td data-label={t('debug.col_kind')}>
                    <span className="status danger">
                      <AlertTriangle size={12} /> {f.failure_kind}
                    </span>
                  </td>
                  <td data-label={t('debug.col_error')} className="error-cell">{f.error_message.slice(0, 200)}</td>
                  <td data-label={t('debug.col_updated')}>{formatRelative(f.updated_at, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </DebugPanel>

      <DebugPanel title={t('debug.recent_audit', { count: audit.length })}>
        {audit.length === 0 ? (
          <p className="field-hint">{t('debug.empty_audit')}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t('debug.col_event')}</th>
                <th>{t('debug.col_actor')}</th>
                <th>{t('debug.col_outcome')}</th>
                <th>{t('debug.col_document')}</th>
                <th>{t('debug.col_created')}</th>
              </tr>
            </thead>
            <tbody>
              {audit.map((ev) => (
                <tr key={ev.id}>
                  <td data-label={t('debug.col_event')}>{ev.event_type}</td>
                  <td data-label={t('debug.col_actor')}>{ev.actor_type}</td>
                  <td data-label={t('debug.col_outcome')}><Status value={ev.outcome} /></td>
                  <td data-label={t('debug.col_document')}>{ev.paperless_document_id ?? '-'}</td>
                  <td data-label={t('debug.col_created')}>{formatRelative(ev.created_at, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </DebugPanel>
    </div>
  );
}

function DebugPanel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <article className="debug-panel">
      <header><h3>{title}</h3></header>
      <div className="table-wrap data-table">{children}</div>
    </article>
  );
}
