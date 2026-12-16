import type { InventoryItem, ReviewItem } from '../api/client';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { stageLabel, statusLabel } from './format';
import { workflowModeLabel } from './workflow';

function selectionLabel(reason: string | undefined, step: string | undefined, run: string | undefined, t: TFunction) {
  switch (reason) {
    case 'workflow_paused': return t('status.paused');
    case 'complete': return t('status.complete');
    case 'already_active': return run ? statusLabel(run, t) : t('status.active');
    case 'excluded_by_tag': return t('inventory.debug_excluded');
    case 'missing_include_tag': return t('inventory.debug_required');
    case 'waiting_review': return t('status.waiting_review');
    case 'no_enabled_stages': return t('workflow.steps.none');
    case 'no_missing_enabled_stage': return t('inventory.debug_all_done');
    case 'missing_enabled_stage':
    case undefined:
      return step ? t('inventory.debug_summary', { step }) : undefined;
    default: return undefined;
  }
}

export function DebugContextDetails({
  context,
  compact
}: {
  context?: InventoryItem['debug_context'] | ReviewItem['debug_context'] | null;
  compact?: boolean;
}) {
  const { t } = useI18n();
  if (!context) return <span className="field-hint">-</span>;
  const code = context.selector_reason?.trim() || undefined;
  const stage = context.next_required_stage?.trim();
  const step = stage ? stageLabel(stage, t) : undefined;
  const run = context.current_run_status?.trim();
  const reason = selectionLabel(code, step, run, t);
  const language = context.prompt_language?.trim() || context.detected_language?.trim();
  const promptLanguage = language && language !== 'und' ? language : t('status.unknown');
  const tagLanguage = context.tag_output_language?.trim() || '–';
  const yesNo = (flag?: boolean | null) => flag == null ? '–' : t(flag ? 'generic.yes' : 'generic.no');
  const summary = compact
    ? reason ?? t('inventory.debug_summary_no_selector', { promptLanguage, tagLanguage })
    : reason
      ? t('review.debug_summary', { reason, promptLanguage, tagLanguage })
      : t('review.debug_summary_no_selector', { promptLanguage, tagLanguage });
  return (
    <details className={`debug-context${compact ? ' compact' : ''}`}>
      <summary>{summary}</summary>
      <dl>
        <div><dt>{t('inventory.language')}</dt><dd>{promptLanguage}</dd></div>
        <div><dt>{t('settings.workflow.tag_output_language')}</dt><dd>{tagLanguage}</dd></div>
        <div><dt>{t('settings.workflow.mode')}</dt><dd>{context.workflow_mode ? workflowModeLabel(context.workflow_mode, t) : '–'}</dd></div>
        <div><dt>{t('settings.workflow.paused')}</dt><dd>{yesNo(context.workflow_paused)}</dd></div>
        <div><dt>{t('settings.workflow.dry_run')}</dt><dd>{yesNo(context.dry_run)}</dd></div>
        <div><dt>{t('inventory.run')}</dt><dd>{run ? statusLabel(run, t) : '–'}</dd></div>
        {step && <div><dt>{t('inventory.debug_step')}</dt><dd>{step}</dd></div>}
        {code && <div><dt>{t('inventory.debug')}</dt><dd><code>{code}</code></dd></div>}
      </dl>
    </details>
  );
}
