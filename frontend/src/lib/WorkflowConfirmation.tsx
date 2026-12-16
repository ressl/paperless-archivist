import { useEffect, useMemo, useState } from 'react';
import { api, type WorkflowPreview } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { ConfirmDialog } from './ConfirmDialog';
import { workflowModeLabel, workflowStageLabel, workflowStages } from './workflow';

type Controls = Pick<WorkflowPreview, 'dry_run' | 'paused'>;

type Props = {
  onConfirm: (expectedRevision?: string) => void;
  onCancel: () => void;
} & (
  | { action: 'enable' | 'resume'; current: Controls; backlog?: number }
  | { action: 'save'; current: Controls & { enabled_stages?: readonly string[] }; changedArchive: boolean; revision?: string }
);

/** Show the live scope when the operator is about to hand work to full auto. */
export function WorkflowConfirmation(props: Props) {
  const { t, formatNumber } = useI18n();
  const { action, current, onCancel, onConfirm } = props;
  const changedArchive = action === 'save' && props.changedArchive;
  const requested = props.action === 'save' ? props.current.enabled_stages : undefined;
  const steps = useMemo(() => requested && workflowStages(requested), [requested]);
  const [preview, setPreview] = useState<WorkflowPreview>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // The server can only count the saved archive. An unsaved connection
    // should never show the previous archive's counts.
    if (changedArchive) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.workflowPreview({ signal, stages: steps }).then((result) => {
      if (!signal.aborted) setPreview(result);
    }).catch(() => {
      if (!signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [attempt, changedArchive, steps]);

  const controls = action === 'save' ? current : preview ?? current;
  const stages = steps ?? preview?.enabled_stages;
  const paused = action !== 'resume' && controls.paused;
  const changed = preview && (
    action === 'save' ? props.revision && preview.revision !== props.revision :
    action === 'resume' && (preview.mode !== 'full_auto' || !preview.paused)
  );
  const loading = !changedArchive && !preview && !failed;
  const title = action === 'save' ? t('workflow.preview.save') :
    action === 'resume' ? t('workflow.preview.resume') :
    t('dashboard.confirm.mode.title', { mode: workflowModeLabel('full_auto', t) });
  const confirmLabel = action === 'save' ? t('generic.save') :
    action === 'resume' ? t('dashboard.auto.resume') : t('dashboard.confirm.mode.confirm');
  const description = stages?.length === 0 ? t('workflow.steps.none') :
    controls.dry_run ? t('workflow.preview.dry') :
    paused ? t('workflow.preview.paused') : t('dashboard.confirm.mode.full_auto_description');

  return (
    <ConfirmDialog
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      confirmDisabled={loading || Boolean(changed)}
      tone={controls.dry_run ? 'default' : 'danger'}
      onConfirm={() => onConfirm(preview?.revision)}
      onCancel={onCancel}
      details={
        <div className="workflow-preview" role="status" aria-live="polite" aria-atomic="true">
          {loading ? t('generic.loading') : changed ? t('workflow.preview.changed') : (
            <>
              {stages && stages.length > 0 && (
                <p className="workflow-scope">
                  <strong>{t('workflow.steps.title')}</strong> · {workflowStageLabel(stages, t)}
                </p>
              )}
              {preview ? (
                <dl>
                  <div><dt>{t('workflow.preview.reviews')}</dt><dd>{formatNumber(preview.eligible_reviews)}</dd></div>
                  <div><dt>{t('workflow.preview.documents')}</dt><dd>{formatNumber(preview.eligible_documents)}</dd></div>
                </dl>
              ) : changedArchive ? <p>{t('workflow.preview.archive')}</p> : (
                <div className="workflow-preview-retry">
                  <span>{t('workflow.preview.unavailable')}</span>
                  <button type="button" className="secondary-button" onClick={() => {
                    setFailed(false);
                    setAttempt((n) => n + 1);
                  }}>{t('generic.retry')}</button>
                </div>
              )}
              <p>{stages?.length === 0 ? t('workflow.steps.disabled') : t('workflow.preview.pending')}</p>
              {stages?.length !== 0 && action !== 'save' && props.backlog != null && props.backlog > 0 && (
                <p>{t('dashboard.confirm.mode.backlog', { count: formatNumber(props.backlog) })}</p>
              )}
            </>
          )}
        </div>
      }
    />
  );
}
