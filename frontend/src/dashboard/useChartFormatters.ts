import { useMemo } from 'react';
import type { StatisticsBucket } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { progressLabel } from '../lib/format';

/** The axis stays short. A tooltip includes the calendar date and full, localized values. */
export function useChartFormatters(bucket: StatisticsBucket, utcHours = false) {
  const { locale, formatPercent } = useI18n();
  return useMemo(() => {
    // Hourly presets show local clock time. Explicit calendar days and larger buckets are UTC.
    const timeZone = utcHours ? 'UTC' : undefined;
    const axis = new Intl.DateTimeFormat(locale, bucket === 'hour'
      ? { hour: '2-digit', minute: '2-digit', timeZone }
      : bucket === 'month'
        ? { month: 'short', year: '2-digit', timeZone: 'UTC' }
        : { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const detail = new Intl.DateTimeFormat(locale, bucket === 'hour'
      ? { dateStyle: 'medium', timeStyle: 'short', timeZone }
      : bucket === 'month'
        ? { month: 'long', year: 'numeric', timeZone: 'UTC' }
        : { dateStyle: 'medium', timeZone: 'UTC' });
    const number = new Intl.NumberFormat(locale);
    const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
    const dateLabel = (formatter: Intl.DateTimeFormat, value: unknown) => {
      const date = new Date(String(value));
      return Number.isFinite(date.getTime()) ? formatter.format(date) : String(value);
    };
    return {
      timeTick: (value: unknown) => dateLabel(axis, value),
      timeLabel: (value: unknown) => dateLabel(detail, value),
      countTick: (value: number) => (Math.abs(value) >= 100_000 ? compact : number).format(value),
      countLabel: (value: unknown) => number.format(Number(value)),
      trendLabel: (value: unknown, _name: unknown, item: { dataKey?: unknown }) =>
        item.dataKey === 'success_rate' || item.dataKey === 'completion_rate'
          ? progressLabel(Number(value) / 100, formatPercent)
          : number.format(Number(value))
    };
  }, [bucket, locale, formatPercent, utcHours]);
}
