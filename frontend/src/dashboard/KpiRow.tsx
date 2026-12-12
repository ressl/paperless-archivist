import type { ReactNode } from 'react';
import { Activity, CircleAlert, Clock3, Coins, Gauge, Inbox, ListChecks, Timer, type LucideIcon } from 'lucide-react';
import type { Counts, DashboardRange, DashboardStats } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { deltaTone, formatDelta, formatMttc, progressLabel } from '../lib/format';

type Metric = {
  label: string;
  icon: LucideIcon;
  value: ReactNode;
  tone?: 'success' | 'warning' | 'danger' | 'info';
  delta?: number | null;
  higherIsBetter?: boolean;
};

function MetricTile({ label, icon: Icon, value, tone, delta, higherIsBetter = false }: Metric) {
  const { t, formatNumber } = useI18n();
  return (
    <div className={`kpi-tile ${tone ?? ''}`}>
      <span className="kpi-icon"><Icon size={18} aria-hidden="true" /></span>
      <span className="kpi-label">{label}</span>
      <strong>{typeof value === 'number' ? formatNumber(value) : value}</strong>
      {delta != null && (
        <em className={deltaTone(delta, higherIsBetter)}>{formatDelta(delta, t, formatNumber)}</em>
      )}
    </div>
  );
}

function ArchiveProgress({ counts }: { counts: Counts }) {
  const { t, formatNumber, formatPercent } = useI18n();
  const { total_documents: total, complete } = counts;
  // Keep the ring and both numbers on the same snapshot. Even a single
  // unfinished document must keep the label below 100%.
  const fraction = total > 0 ? Math.min(1, Math.max(0, complete / total)) : 0;
  const percent = progressLabel(fraction, formatPercent);
  return (
    <div className="archive-progress">
      <div>
        <span>{t('dashboard.metric.documents')}</span>
        <strong>{formatNumber(total)}</strong>
        <span>{t('dashboard.metric.completed_count', { count: formatNumber(complete) })}</span>
      </div>
      <div className="completion-ring">
        <svg viewBox="0 0 100 100" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="8">
          <circle cx="50" cy="50" r="45" opacity=".18" />
          <circle cx="50" cy="50" r="45" pathLength="100" strokeDasharray={`${fraction * 100} 100`} transform="rotate(-90 50 50)" />
        </svg>
        <span className="sr-only">{t('dashboard.metric.completion')} </span>
        {total > 0 ? percent : '–'}
      </div>
    </div>
  );
}

export function KpiRow({
  stats,
  counts,
  range
}: {
  stats: DashboardStats | null;
  counts: Counts;
  range: DashboardRange;
}) {
  const { t, locale, formatMs, formatCost } = useI18n();
  // With no earlier window the server fills the comparison with zeroes.
  const comparison = range === 'all' ? null : stats?.comparison;
  const backlog = stats?.kpis.open_backlog ?? counts.total_documents - counts.complete;
  const delta = comparison?.open_backlog_delta ?? 0;
  const cost = stats?.kpis.cost_in_range_usd;

  return (
    <div className="kpi-grid">
      <ArchiveProgress counts={counts} />
      <div className="kpi-counts">
        <MetricTile
          icon={Inbox}
          label={t('dashboard.metric.open_backlog')}
          value={backlog}
          tone={backlog === 0 || delta < 0 ? 'success' : delta === 0 ? undefined : delta >= backlog / 4 ? 'danger' : 'warning'}
          delta={comparison?.open_backlog_delta}
        />
        <MetricTile icon={Activity} label={t('dashboard.metric.running_now')} value={stats?.kpis.running_jobs ?? counts.running} tone="info" />
        <MetricTile icon={ListChecks} label={t('dashboard.metric.review_queue')} value={counts.waiting_review} tone={counts.waiting_review ? 'warning' : undefined} />
        <MetricTile icon={CircleAlert} label={t('dashboard.metric.failed')} value={counts.failed} tone={counts.failed ? 'danger' : undefined} />
      </div>
      <div className="kpi-period card">
        <MetricTile icon={Gauge} label={t('dashboard.metric.throughput')} value={stats?.kpis.throughput ?? '–'} delta={comparison?.jobs_succeeded_delta} higherIsBetter />
        <MetricTile icon={Timer} label={t('dashboard.metric.mttc')} value={formatMttc(stats?.kpis.mttc_seconds, locale)} />
        <MetricTile icon={Clock3} label={t('dashboard.metric.p95_latency')} value={formatMs(stats?.kpis.p95_stage_duration_ms ?? 0)} />
        <MetricTile
          icon={Coins}
          label={t('dashboard.metric.cost', { range: t(`dashboard.range.${range}`) })}
          value={formatCost(cost)}
        />
      </div>
    </div>
  );
}
