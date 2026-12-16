import { api, type RetentionConfirmation, type RetentionPreview } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { ConfirmDialog } from '../lib/ConfirmDialog';
import { useResource } from '../lib/useResource';
import { useAuditTime } from './useAuditTime';

const categories = {
  audit_events: 'audit.retention.events',
  dashboard_snapshots: 'audit.retention.snapshots',
  ai_artifacts: 'audit.retention.artifacts',
  provider_calls: 'audit.retention.usage',
  ocr_page_cache: 'audit.retention.pages',
  pipeline_runs: 'dashboard.live.runs',
  jobs: 'dashboard.live.jobs'
} as const satisfies Record<keyof RetentionPreview['counts'], string>;

const keys = Object.keys(categories) as Array<keyof typeof categories>;

type Props = {
  onConfirm: (confirmation: RetentionConfirmation) => void;
  onCancel: () => void;
};

export function RetentionDialog({ onConfirm, onCancel }: Props) {
  const { t, formatNumber } = useI18n();
  const formatTime = useAuditTime();
  const request = useResource((signal) => api.retentionPreview({ signal }), []);
  const preview = request.loading || request.error ? undefined : request.data;
  const hasRows = preview && keys.some(key => preview.counts[key] > 0);

  return (
    <ConfirmDialog
      title={t('audit.retention_confirm.title')}
      description={t('audit.retention_confirm.description')}
      confirmLabel={t('audit.apply_retention')}
      confirmDisabled={!hasRows}
      tone="danger"
      onConfirm={() => {
        if (preview && hasRows) onConfirm({ revision: preview.revision, as_of: preview.as_of });
      }}
      onCancel={onCancel}
      details={
        <div className="retention-preview" role="status" aria-atomic="true">
          {preview ? (
            <>
              <strong>{t('audit.retention_confirm.estimate')}</strong>
              <time dateTime={preview.as_of}>{formatTime(preview.as_of)} UTC</time>
              {hasRows ? (
                <dl>
                  {keys.map(key => (
                    <div key={key}>
                      <dt>{t(categories[key])}</dt>
                      <dd>{formatNumber(preview.counts[key])}</dd>
                    </div>
                  ))}
                </dl>
              ) : <strong>{t('audit.retention_confirm.empty')}</strong>}
              <p>{t('audit.retention_confirm.scope', {
                audit_days: formatNumber(preview.audit_retention_days),
                run_days: formatNumber(preview.runs_retention_days),
                artifact_days: formatNumber(preview.ai_artifact_retention_days)
              })}</p>
            </>
          ) : request.loading ? t('generic.loading') : (
            <div className="workflow-preview-retry">
              <span>{t('audit.retention_confirm.unavailable')}</span>
              <button type="button" className="secondary-button" onClick={() => void request.reload()}>
                {t('generic.retry')}
              </button>
            </div>
          )}
        </div>
      }
    />
  );
}
