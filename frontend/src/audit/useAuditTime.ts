import { useMemo } from 'react';
import { useI18n } from '../i18n/I18nProvider';

/** The audit API treats calendar-date filters as UTC days, including both endpoints. */
export function useAuditTime() {
  const { locale } = useI18n();
  return useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC'
    });
    return (timestamp: string) => {
      const date = new Date(timestamp);
      return Number.isFinite(date.getTime()) ? formatter.format(date) : '–';
    };
  }, [locale]);
}
