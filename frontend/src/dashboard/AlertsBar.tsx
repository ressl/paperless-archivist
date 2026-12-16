import { AlertTriangle } from 'lucide-react';
import { NeedsAttentionItem } from '../api/client';
import { localizedMessage, useI18n } from '../i18n/I18nProvider';

function alertText(item: NeedsAttentionItem, { t, formatNumber }: ReturnType<typeof useI18n>) {
  const { kind, details } = item;
  switch (kind) {
    case 'stuck_runs':
      return { title: t('dashboard.recovery.stuck_runs'), description: t('dashboard.alerts.stuck') };
    case 'stale_leases':
      return { title: t('dashboard.recovery.stale_leases'), description: t('dashboard.alerts.expired') };
    case 'blocked_jobs':
      if (!details || !('blocked_by_failed' in details)) break;
      if (!details.blocked_by_failed) {
        return { title: t('dashboard.alerts.review_title'), description: t('dashboard.alerts.review') };
      }
      return {
        title: t('dashboard.alerts.blocked_title'),
        description: t('dashboard.alerts.blocked', {
          failed: formatNumber(details.blocked_by_failed),
          review: formatNumber(details.blocked_by_review)
        })
      };
    case 'provider_cooldown':
      if (!details || !('providers' in details)) break;
      return {
        title: t('dashboard.alerts.cooldown_title'),
        description: t('dashboard.alerts.cooldown', { providers: details.providers.join(', ') })
      };
    case 'quota_low':
      if (!details || !('window' in details)) break;
      return {
        title: t(details.window === 'hourly' ? 'dashboard.alerts.hourly_title' : 'dashboard.alerts.daily_title'),
        description: t('dashboard.alerts.quota')
      };
    case 'provider_error':
      return { title: t('dashboard.alerts.failure_title'), description: t('dashboard.alerts.failure') };
    case 'dry_run_active':
      return { title: t('dashboard.workflow.dry_run_banner_title'), description: t('dashboard.workflow.dry_run_banner_body') };
  }
  // Older servers may omit structured details, newer ones can add new kinds.
  return item;
}

export function AlertsBar({
  items,
  busy,
  onAction
}: {
  items: NeedsAttentionItem[];
  busy: boolean;
  onAction: (item: NeedsAttentionItem) => void;
}) {
  const i18n = useI18n();
  const { t, formatNumber } = i18n;
  if (items.length === 0) return null;
  return (
    <section className="alerts-bar" role="region" aria-label={t('dashboard.alerts.title')}>
      <header>
        <AlertTriangle size={16} />
        <strong>{t('dashboard.alerts.title')}</strong>
      </header>
      <ul>
        {items.map((item, idx) => {
          const { title, description } = alertText(item, i18n);
          return (
            <li key={`${item.kind}-${idx}`} className={`alert-item severity-${item.severity}`}>
              <div className="alert-text">
                <strong>{title}</strong>
                <span>{description}</span>
              </div>
              {item.count != null && <span className="alert-count">{formatNumber(item.count)}</span>}
              {item.action_key && (
                <button type="button" disabled={busy} onClick={() => onAction(item)} className="alert-action">
                  {localizedMessage(item.action_key, t, item.action_key)}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
