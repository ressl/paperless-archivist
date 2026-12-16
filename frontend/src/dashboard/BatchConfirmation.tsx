import { api, type BatchPreview } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { ConfirmDialog } from '../lib/ConfirmDialog';
import { useResource } from '../lib/useResource';
import { manualRunEffect, workflowModeLabel, workflowStageLabel } from '../lib/workflow';

export type BatchAction = keyof BatchPreview['counts'];

const labels = {
  missing_ocr: 'queue_ocr',
  full: 'queue_full',
  failed: 'rerun_failed'
} as const;

type Props = {
  action: BatchAction;
  onCancel: () => void;
  onConfirm: (revision: string) => void;
};

export function BatchConfirmation({ action, onConfirm, onCancel }: Props) {
  const { t, formatNumber } = useI18n();
  const request = useResource((signal) => api.batchPreview({ signal }), []);
  const preview = request.loading || request.error ? undefined : request.data;
  const label = labels[action];
  const count = preview?.counts[action] ?? 0;
  const canWrite = preview?.mode === 'full_auto' && !preview.dry_run;
  return (
    <ConfirmDialog
      title={t(`dashboard.confirm.${label}.title`)}
      description={t(`dashboard.confirm.${label}.description`)}
      confirmLabel={t(`dashboard.action.${label}`)}
      confirmDisabled={!preview || count === 0}
      tone={canWrite && count > 0 ? 'danger' : 'default'}
      onConfirm={() => { if (preview && count > 0) onConfirm(preview.revision); }}
      onCancel={onCancel}
      details={
        <div className="workflow-preview" role="status" aria-atomic="true">
          {preview ? (
            <>
              <dl>
                <div><dt>{t('workflow.preview.documents')}</dt><dd>{formatNumber(count)}</dd></div>
              </dl>
              <p>
                <strong>{t('workflow.steps.title')}</strong> · {workflowStageLabel(action === 'missing_ocr' ? ['ocr'] : preview.enabled_stages, t)}
              </p>
              <p><strong>{t('dashboard.auto.processing_mode')}</strong> · {workflowModeLabel(preview.mode, t)}</p>
              {count > 0 && (
                <>
                  <p>{manualRunEffect(preview.mode, preview.dry_run, t)}</p>
                  <p className="field-hint">{t('dashboard.batch.snapshot')}</p>
                </>
              )}
            </>
          ) : request.loading && t('generic.loading')}
          {!request.loading && count === 0 && (
            <div className="workflow-preview-retry">
              <span>{preview ? t('dashboard.batch.empty') : t('dashboard.batch.unavailable')}</span>
              <button type="button" className="secondary-button" onClick={() => void request.reload()}>{t('generic.retry')}</button>
            </div>
          )}
        </div>
      }
    />
  );
}
