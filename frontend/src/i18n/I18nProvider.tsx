import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { languageOptions } from '../data/worldLanguages';
import {
  enMessages,
  fallbackLocale,
  hasMessageKey,
  isCompleteLocale,
  loadLocaleMessages,
  type CompleteLocale,
  type LocaleMessages,
  type MessageKey
} from './messages';

const localeStorageKey = 'paperless-archivist.ui-locale';

export type TFunction = (key: MessageKey, values?: Record<string, string | number>) => string;

export type UiLocaleOption = {
  tag: string;
  uiName: string;
  nativeName: string;
  status: 'complete' | 'fallback';
};

type I18nContextValue = {
  locale: string;
  messageLocale: CompleteLocale;
  setLocale: (locale: string) => void;
  localeOptions: UiLocaleOption[];
  t: TFunction;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  /** Locale-aware percentage of a 0..1 ratio; `fractionDigits` defaults to 0. */
  formatPercent: (value: number, fractionDigits?: number) => string;
  formatMs: (value: number) => string;
  formatCost: (value?: number | null) => string;
  formatDocumentDate: (value?: string | null) => string;
  formatDateTime: (value?: string | null) => string;
  formatRelativeTime: (value?: string | null) => string;
};

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState(() => initialLocale());
  const messageLocale = resolveMessageLocale(locale);

  // English is always available synchronously; other locales are loaded on demand.
  // Until the active locale's bundle resolves, `t` falls back to English so there is
  // no flash of missing strings.
  const [loadedMessages, setLoadedMessages] = useState<Partial<Record<CompleteLocale, LocaleMessages>>>(
    () => ({ en: enMessages })
  );

  useEffect(() => {
    if (loadedMessages[messageLocale]) return;
    let cancelled = false;
    loadLocaleMessages(messageLocale)
      .then((loaded) => {
        if (cancelled) return;
        setLoadedMessages((prev) => (prev[messageLocale] ? prev : { ...prev, [messageLocale]: loaded }));
      })
      .catch(() => {
        // Locale bundle failed to load; the English fallback remains in effect.
      });
    return () => {
      cancelled = true;
    };
  }, [loadedMessages, messageLocale]);

  // Screen readers should pronounce the displayed messages, including the English fallback.
  const displayedLanguage = loadedMessages[messageLocale] ? messageLocale : fallbackLocale;
  useEffect(() => {
    document.documentElement.lang = displayedLanguage;
  }, [displayedLanguage]);

  const t = useCallback<TFunction>(
    (key, values) => {
      const active = loadedMessages[messageLocale];
      return interpolate(active?.[key] ?? enMessages[key] ?? key, values);
    },
    [loadedMessages, messageLocale]
  );

  const setLocale = useCallback((nextLocale: string) => {
    const normalized = normalizeLocale(nextLocale);
    setLocaleState(normalized);
    try {
      window.localStorage.setItem(localeStorageKey, normalized);
    } catch {
      // Locale persistence is nice-to-have; the selected locale still works for the current session.
    }
  }, []);

  const localeOptions = useMemo<UiLocaleOption[]>(
    () =>
      languageOptions(locale).map((option) => {
        const base = baseLanguage(option.tag);
        return {
          ...option,
          status: isCompleteLocale(base) ? 'complete' : 'fallback'
        };
      }),
    [locale]
  );

  const formatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, options).format(value),
    [locale]
  );

  const formatPercent = useCallback(
    (value: number, fractionDigits = 0) =>
      new Intl.NumberFormat(locale, {
        style: 'percent',
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits
      }).format(Number.isFinite(value) ? value : 0),
    [locale]
  );

  const formatCost = useMemo(() => {
    const dollars = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' });
    return (cost?: number | null) => {
      if (cost == null || !Number.isFinite(cost)) return '–';
      return cost > 0 && cost < 0.01 ? `<${dollars.format(0.01)}` : dollars.format(cost);
    };
  }, [locale]);

  const formatMs = useMemo(() => {
    const seconds = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    return (ms: number) => {
      if (!Number.isFinite(ms) || ms <= 0) return '–';
      if (ms < 1) return '<1\u00a0ms';
      return ms >= 1000 ? `${seconds.format(ms / 1000)} s` : `${Math.round(ms)} ms`;
    };
  }, [locale]);

  const formatDocumentDate = useMemo(() => {
    // Paperless document dates are calendar days, not instants in the viewer's time zone.
    const days = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
    return (value?: string | null) => {
      const date = value ? new Date(value) : null;
      return date && Number.isFinite(date.getTime()) ? days.format(date) : '–';
    };
  }, [locale]);

  const formatDateTime = useMemo(() => {
    const times = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
    return (value?: string | null) => {
      const date = value ? new Date(value) : null;
      return date && Number.isFinite(date.getTime()) ? times.format(date) : '-';
    };
  }, [locale]);

  const formatRelativeTime = useCallback(
    (value?: string | null) => {
      if (!value) return '-';
      const timestamp = new Date(value).getTime();
      if (!Number.isFinite(timestamp)) return '-';
      const deltaSeconds = Math.round((Date.now() - timestamp) / 1000);
      const future = deltaSeconds < 0;
      const seconds = Math.abs(deltaSeconds);
      if (seconds < 10) return future ? t('time.in_few_seconds') : t('time.just_now');
      if (seconds < 60) {
        return t(future ? 'time.in_seconds' : 'time.seconds_ago', { value: seconds });
      }
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) {
        return t(future ? 'time.in_minutes' : 'time.minutes_ago', { value: minutes });
      }
      const hours = Math.round(minutes / 60);
      if (hours < 24) {
        return t(future ? 'time.in_hours' : 'time.hours_ago', { value: hours });
      }
      return formatDateTime(value);
    },
    [formatDateTime, t]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      messageLocale,
      setLocale,
      localeOptions,
      t,
      formatNumber,
      formatPercent,
      formatMs,
      formatCost,
      formatDocumentDate,
      formatDateTime,
      formatRelativeTime
    }),
    [formatMs, formatCost, formatDocumentDate, formatDateTime, formatNumber, formatPercent, formatRelativeTime, locale, localeOptions, messageLocale, setLocale, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useI18n must be used inside I18nProvider');
  return value;
}

export function resolveMessageLocale(locale: string): CompleteLocale {
  const base = baseLanguage(locale);
  return isCompleteLocale(base) ? base : fallbackLocale;
}

export function localizedMessage(key: string, t: TFunction, fallback: string) {
  return hasMessageKey(key) ? t(key) : fallback;
}

function initialLocale() {
  try {
    const stored = window.localStorage.getItem(localeStorageKey);
    if (stored) return normalizeLocale(stored);
  } catch {
    // Browser storage can be blocked. Fall back to browser language below.
  }
  return normalizeLocale(window.navigator.languages?.[0] ?? window.navigator.language ?? fallbackLocale);
}

function normalizeLocale(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return fallbackLocale;
  try {
    return Intl.getCanonicalLocales(trimmed)[0] ?? fallbackLocale;
  } catch {
    return baseLanguage(trimmed);
  }
}

function baseLanguage(locale: string) {
  return locale.trim().toLowerCase().split('-')[0] || fallbackLocale;
}

function interpolate(template: string, values?: Record<string, string | number>) {
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}
