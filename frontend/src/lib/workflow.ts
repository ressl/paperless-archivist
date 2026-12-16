import type { ProcessingMode, WorkflowStages } from '../api/client';
import type { TFunction } from '../i18n/I18nProvider';
import { stageLabel } from './format';

export const WORKFLOW_STAGES: WorkflowStages = ['ocr', 'metadata'];

/** Old responses without a list use the original two-step workflow. */
export function workflowStages(enabled?: readonly string[]): WorkflowStages {
  return enabled ? WORKFLOW_STAGES.filter((stage) => enabled.includes(stage)) : WORKFLOW_STAGES;
}

export function workflowStageLabel(enabled: WorkflowStages, t: TFunction): string {
  return enabled.length
    ? enabled.map((stage) => stageLabel(stage, t)).join(' → ')
    : t('workflow.steps.none');
}

export const workflowModeOptions: Array<{
  value: ProcessingMode;
  labelKey: Parameters<TFunction>[0];
  descriptionKey: Parameters<TFunction>[0];
}> = [
  {
    value: 'manual_review',
    labelKey: 'workflow.mode.manual.label',
    descriptionKey: 'workflow.mode.manual.description'
  },
  {
    value: 'auto_select_review',
    labelKey: 'workflow.mode.auto_select_review.label',
    descriptionKey: 'workflow.mode.auto_select_review.description'
  },
  {
    value: 'full_auto',
    labelKey: 'workflow.mode.full_auto.label',
    descriptionKey: 'workflow.mode.full_auto.description'
  }
];

export const workflowModeLabel = (mode: string, t: TFunction) => {
  const option = workflowModeOptions.find((entry) => entry.value === mode);
  return option ? t(option.labelKey) : mode;
};

/** Manual queues can still write during a pause in automatic selection. */
export function manualRunEffect(mode: ProcessingMode, dryRun: boolean, t: TFunction): string {
  if (dryRun) return t('workflow.preview.dry');
  return mode === 'full_auto' ? t('dashboard.batch.direct') : t('dashboard.batch.manual');
}

export const workflowModeDescription = (
  mode: ProcessingMode,
  t: TFunction,
  controls?: { paused?: boolean; dry_run?: boolean } | null
) => {
  if (mode === 'full_auto' && controls?.dry_run) return t('workflow.preview.dry');
  if (mode === 'full_auto' && controls?.paused) return t('workflow.preview.paused');
  if (mode === 'auto_select_review' && controls?.paused) return t('workflow.mode.manual.description');
  const option = workflowModeOptions.find((entry) => entry.value === mode);
  return option ? t(option.descriptionKey) : '';
};
