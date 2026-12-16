import type { TFunction } from '../i18n/I18nProvider';

type PercentFormatter = (value: number, fractionDigits?: number) => string;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Avoid rounding both sides of a close threshold to the same whole percent. */
export function confidenceLabel(value: number, formatPercent: PercentFormatter) {
  const percent = value * 100;
  for (let digits = 0; digits < 3; digits++) {
    if (Math.abs(Number(percent.toFixed(digits)) - percent) < 0.00001) return formatPercent(value, digits);
  }
  return formatPercent(value, 3);
}

// Rust unit variants are strings. Other variants are single-key objects.
// Older traces can use a flat {kind, got, threshold} shape instead.
function describeWarning(raw: unknown, t: TFunction, formatPercent: PercentFormatter, reported: Set<string>): string {
  if (raw == null) return '';
  const entry = record(raw) ? raw : {};
  const keys = Object.keys(entry);
  const key = keys.length === 1 ? keys[0] : undefined;
  const kind = typeof raw === 'string' ? raw : typeof entry.kind === 'string' ? entry.kind : key;
  const payload = key && key !== 'kind' ? entry[key] : entry;
  const details = record(payload) ? payload : {};
  const withName = (label: string) => typeof payload === 'string' && payload ? label + ' · ' + payload : label;
  switch (kind) {
    case 'LowConfidence':
    case 'confidence_below_threshold': {
      const actual = details.actual ?? details.got;
      const threshold = details.threshold;
      if (typeof actual !== 'number' || typeof threshold !== 'number') return t('inventory.diagnose.reason.below_threshold');
      const label = confidenceLabel(actual, formatPercent);
      reported.add(label);
      return t('validation.confidence', {
        actual: label,
        threshold: confidenceLabel(threshold, formatPercent)
      });
    }
    case 'UnknownChoice': return withName(t('inventory.diagnose.reason.unknown_choice'));
    case 'UnknownTag': return withName(t('validation.unknown_tag'));
    case 'WorkflowTag': return withName(t('validation.workflow_tag'));
    case 'InvalidDate': return withName(t('validation.invalid_date'));
    case 'InvalidTitle': return t('validation.invalid_title');
    case 'EmptyOutput': return t('validation.empty_output');
    case 'TooManyTags':
    case 'TitleTooLong': {
      const label = kind === 'TooManyTags' ? t('inventory.diagnose.reason.over_max_tags') : t('validation.title_length');
      const { count, max } = details;
      return typeof count === 'number' && typeof max === 'number' ? label + ' · ' + count + ' / ' + max : label;
    }
    case 'DataQuality':
      if (typeof payload === 'string') return payload;
      break;
  }
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

export function validationWarnings(value: unknown, t: TFunction, formatPercent: PercentFormatter) {
  const items = Array.isArray(value) ? value : [value];
  const reported = new Set<string>();
  const labels = items.map(item => describeWarning(item, t, formatPercent, reported)).filter(Boolean);
  return { messages: Array.from(new Set(labels)), reported };
}
