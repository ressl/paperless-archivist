import { useId, useRef, useState } from 'react';
import type { RuntimeSettings } from '../../api/client';
import { useI18n } from '../../i18n/I18nProvider';
import { CommaListInput, FormField, Section } from '../../lib/ui';
import { stageLabel } from '../../lib/format';
import { WORKFLOW_STAGES, workflowModeDescription, workflowModeOptions, workflowStages } from '../../lib/workflow';

const limitKeys = ['hourly_document_limit', 'daily_document_limit'] as const;
type LimitKey = typeof limitKeys[number];
const MAX_DOCUMENT_LIMIT = 100_000;

/** Only an intentional empty input removes a cap. Preserve invalid text for
 * correction and keep the last valid setting until the operator fixes it. */
export function useWorkflowLimits() {
  const [errors, setErrors] = useState<Partial<Record<LimitKey, string>>>({});
  const firstError = limitKeys.find((key) => errors[key] !== undefined);
  const firstErrorRef = useRef<HTMLInputElement>(null);

  const parse = (key: LimitKey, raw: string) => {
    const valid = raw === '' || (/^[0-9]+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= MAX_DOCUMENT_LIMIT);
    setErrors((current) => ({ ...current, [key]: valid ? undefined : raw }));
    if (!valid) return undefined;
    return raw === '' ? null : Number(raw);
  };
  return { errors, parse, firstError, firstErrorRef };
}

export function WorkflowProcessingSection({
  value,
  provider,
  limits,
  onChange
}: {
  value: RuntimeSettings['workflow'];
  provider?: RuntimeSettings['ai']['providers'][number] | null;
  limits: ReturnType<typeof useWorkflowLimits>;
  onChange: (patch: Partial<RuntimeSettings['workflow']>) => void;
}) {
  const { t, formatNumber } = useI18n();
  const ids = {
    mode: useId(),
    steps: useId(),
    help: useId(),
    hourly: useId(),
    daily: useId(),
    include: useId(),
    exclude: useId()
  };
  const stages = workflowStages(value.enabled_stages);
  const limitField = (key: LimitKey, label: string, id: string) => {
    const override = provider?.tuning?.[key];
    const invalid = limits.errors[key];
    return (
      <FormField
        htmlFor={id}
        label={label}
        help={override != null && provider ? t(override === 0 ? 'settings.workflow.limit_zero' : 'settings.workflow.limit_override', {
          provider: provider.name, value: formatNumber(override)
        }) : undefined}
        error={invalid !== undefined
          ? t('settings.workflow.limit_invalid', { max: formatNumber(MAX_DOCUMENT_LIMIT) })
          : undefined}
      >
        <input
          id={id}
          ref={limits.firstError === key ? limits.firstErrorRef : undefined}
          type="text"
          inputMode="numeric"
          value={invalid ?? value[key] ?? ''}
          placeholder={t('settings.workflow.limit_placeholder')}
          onChange={(event) => {
            const parsed = limits.parse(key, event.target.value);
            if (parsed !== undefined) onChange({ [key]: parsed });
          }}
        />
      </FormField>
    );
  };
  return (
    <Section title={t('settings.workflow.section.processing')}>
      <FormField
        label={t('settings.workflow.mode')}
        help={stages.length ? workflowModeDescription(value.mode, t, value) : undefined}
        htmlFor={ids.mode}
      >
        <select
          id={ids.mode}
          value={value.mode}
          onChange={(event) => onChange({ mode: event.target.value as RuntimeSettings['workflow']['mode'] })}
        >
          {workflowModeOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {t(option.labelKey)}
            </option>
          ))}
        </select>
      </FormField>
      <div className="workflow-steps" role="group" aria-labelledby={ids.steps} aria-describedby={ids.help}>
        <strong id={ids.steps}>{t('workflow.steps.title')}</strong>
        <div>
          {WORKFLOW_STAGES.map((stage) => {
            const checked = stages.includes(stage);
            return (
              <label key={stage} className="inline" data-selected={checked}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => onChange({
                    enabled_stages: checked
                      ? stages.filter((step) => step !== stage)
                      : workflowStages([...stages, stage])
                  })}
                />
                {stageLabel(stage, t)}
              </label>
            );
          })}
        </div>
        {stages.length > 0 && <p className="field-hint" id={ids.help}>{t('workflow.steps.help')}</p>}
        {stages.length < WORKFLOW_STAGES.length && (
          <p id={stages.length ? undefined : ids.help} className="field-hint" role="status">
            {stages.length === 0 && <>{t('workflow.steps.none')}{' '}</>}
            {t('workflow.steps.disabled')}
          </p>
        )}
      </div>
      <label className="inline">
        <input type="checkbox" checked={value.paused} onChange={(event) => onChange({ paused: event.target.checked })} />
        {t('settings.workflow.paused')}
      </label>
      <label className="inline">
        <input type="checkbox" checked={value.dry_run} onChange={(event) => onChange({ dry_run: event.target.checked })} />
        {t('settings.workflow.dry_run')}
      </label>
      {limitField('hourly_document_limit', t('settings.workflow.hourly_limit'), ids.hourly)}
      {limitField('daily_document_limit', t('settings.workflow.daily_limit'), ids.daily)}
      <FormField label={t('settings.workflow.include_tags')} htmlFor={ids.include}>
        <CommaListInput
          id={ids.include}
          values={value.rules.include_tags}
          onCommit={(include_tags) => onChange({ rules: { ...value.rules, include_tags } })}
          placeholder={t('settings.workflow.optional_tags')}
        />
      </FormField>
      <FormField label={t('settings.workflow.exclude_tags')} htmlFor={ids.exclude}>
        <CommaListInput
          id={ids.exclude}
          values={value.rules.exclude_tags}
          onCommit={(exclude_tags) => onChange({ rules: { ...value.rules, exclude_tags } })}
          placeholder={t('settings.workflow.optional_tags')}
        />
      </FormField>
    </Section>
  );
}
