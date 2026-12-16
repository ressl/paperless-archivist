import { localizedMessage, type TFunction } from '../i18n/I18nProvider';

/** Native date inputs hide invalid dates, while Date normalizes some to the next month. */
export function isCalendarDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const day = new Date(value);
  return Number.isFinite(day.getTime()) && day.toISOString().startsWith(value);
}

export function stageLabel(stage: string, t?: TFunction) {
  const labels: Record<string, string> = {
    ocr: 'OCR',
    ocr_fix: 'OCR Fix',
    title: 'Title',
    document_type: 'Type',
    document_date: 'Date',
    correspondent: 'Correspondent',
    tags: 'Tags',
    fields: 'Fields',
    apply: 'Apply'
  };
  return t ? localizedMessage(`stage.${stage}`, t, labels[stage] ?? statusLabel(stage, t)) : labels[stage] ?? statusLabel(stage);
}

export function statusLabel(value: string, t?: TFunction) {
  if (t) return localizedMessage(`status.${value}`, t, titleCaseStatus(value));
  return titleCaseStatus(value);
}

export function titleCaseStatus(value: string) {
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatDelta(value: number, t: TFunction, formatNumber: (value: number) => string) {
  if (value === 0) return t('delta.zero');
  return t('delta.value', { value: `${value > 0 ? '+' : ''}${formatNumber(value)}` });
}

export function formatPercent(value: number) {
  if (!Number.isFinite(value)) return '0%';
  return `${Math.round(value * 100)}%`;
}

export function formatRelativeTime(value?: string | null) {
  if (!value) return '-';
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return '-';
  const deltaSeconds = Math.round((Date.now() - timestamp) / 1000);
  const future = deltaSeconds < 0;
  const seconds = Math.abs(deltaSeconds);
  if (seconds < 10) return future ? 'in a few seconds' : 'just now';
  if (seconds < 60) return future ? `in ${seconds}s` : `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return future ? `in ${minutes}m` : `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return future ? `in ${hours}h` : `${hours}h ago`;
  return new Date(value).toLocaleString();
}

export function shortId(value: string) {
  return value.slice(0, 8);
}

/** A rounded percentage must never imply that every item (or no item) is done. */
export function progressLabel(fraction: number, formatPercent: (value: number) => string) {
  if (fraction > 0 && fraction < 0.005) return `<${formatPercent(0.01)}`;
  if (fraction >= 0.995 && fraction < 1) return `<${formatPercent(1)}`;
  return formatPercent(fraction);
}

export function formatMttc(value?: number | null, locale = 'en') {
  if (value == null || !Number.isFinite(value) || value <= 0) return '–';
  const unit = (amount: number, name: string) =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' })
      .format(amount).replaceAll(' ', '\u00a0');
  if (value < 0.001) return `<${unit(1, 'millisecond')}`;
  if (value < 1) return unit(Math.round(value * 1000), 'millisecond');

  const roundedSeconds = Math.round(value);
  if (roundedSeconds < 60) return unit(roundedSeconds, 'second');
  if (roundedSeconds < 3600) {
    const minutes = unit(Math.floor(roundedSeconds / 60), 'minute');
    const seconds = roundedSeconds % 60;
    return seconds > 0 ? `${minutes} ${unit(seconds, 'second')}` : minutes;
  }
  const roundedMinutes = Math.round(value / 60);
  const hours = unit(Math.floor(roundedMinutes / 60), 'hour');
  const minutes = roundedMinutes % 60;
  return minutes > 0 ? `${hours} ${unit(minutes, 'minute')}` : hours;
}

// Tone for a change indicator. `higherIsBetter` says whether a rising value is
// good (e.g. throughput) or bad (e.g. failures/backlog), so the colour encodes
// good/bad rather than merely up/down — a rising failure count must read red,
// not green. Pass higherIsBetter=false for "less is better" metrics.
export function deltaTone(value: number, higherIsBetter = true) {
  if (value === 0) return 'delta';
  const isGood = value > 0 ? higherIsBetter : !higherIsBetter;
  const direction = value > 0 ? 'up' : 'down';
  return `delta ${direction} ${isGood ? 'good' : 'bad'}`;
}
