import { isCalendarDay, statusLabel } from '../lib/format';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Archive, Check, ChevronDown, FileText, Filter, Shield, X } from 'lucide-react';
import { api, ApiError, AuditEvent, AuditIntegrityReport, AuditQueryParams, RetentionConfirmation, RetentionResult } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { ActionButton, Button, FormField, PageHeader, Status, localizedErrorMessage, run } from '../lib/ui';
import { RetentionDialog } from './RetentionDialog';
import { replaceLocation, useLocation } from '../lib/router';
import { parseDocumentId } from '../lib/documentId';
import { EmptyState, ErrorState, LoadingState } from '../lib/states';
import { useResource } from '../lib/useResource';
import { AuditDiffDrawer } from './AuditDiffDrawer';
import { useAuditTime } from './useAuditTime';

/** Page size of the audit log (#448); older events load via the keyset cursor. */
const AUDIT_PAGE_SIZE = 100;

/** Filter fields mirrored into the URL so a filtered view survives reloads (#448). */
const AUDIT_FILTER_KEYS = ['actor', 'actor_type', 'event_type', 'document_id', 'outcome', 'from', 'to'] as const;
type AuditFilterKey = (typeof AUDIT_FILTER_KEYS)[number];
type AuditFilters = Partial<Record<AuditFilterKey, string>>;

const OUTCOMES = [
  'success',
  'failed',
  'retry',
  'warning',
  'applied',
  'dropped',
  'rejected',
  'review',
  'skipped',
  'validation_failed',
  'partial_failure'
] as const;

function filtersFromSearch(search: string): AuditFilters {
  const sp = new URLSearchParams(search);
  const filters: AuditFilters = {};
  for (const key of AUDIT_FILTER_KEYS) {
    const value = sp.get(key)?.trim();
    if (value) filters[key] = value;
  }
  return filters;
}

function filtersToSearch(filters: AuditFilters): string {
  const sp = new URLSearchParams();
  for (const key of AUDIT_FILTER_KEYS) {
    const value = filters[key]?.trim();
    if (value) sp.set(key, value);
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

// A native date input silently hides timestamps and malformed calendar days.
// Keep these visible and editable when opening a bookmarked search.
function dateFieldType(value?: string) {
  return !value || isCalendarDay(value) ? 'date' : 'text';
}

type AuditProps = {
  setError: (error: string | null) => void;
  canManageSettings?: boolean;
};

export function Audit({ setError, canManageSettings = false }: AuditProps) {
  const { t, formatNumber } = useI18n();
  const formatTime = useAuditTime();
  const [retentionResult, setRetentionResult] = useState<RetentionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [showRetention, setShowRetention] = useState(false);
  const onError = (err: unknown) => setError(localizedErrorMessage(err, t));
  // Applied filters drive the query; the draft is what the form shows (#448).
  const { search, pathname } = useLocation();
  const filters = useMemo(() => filtersFromSearch(search), [search]);
  const [draft, setDraft] = useState<AuditFilters>(filters);
  const filterKey = filtersToSearch(filters);
  const draftPending = filtersToSearch(draft) !== filterKey;
  const invalidId = Boolean(draft.document_id?.trim() && parseDocumentId(draft.document_id) === null);
  const invalidRange = Boolean(draft.from && draft.to && isCalendarDay(draft.from) &&
    isCalendarDay(draft.to) && draft.from > draft.to);
  const [loadingMore, setLoadingMore] = useState(false);
  const [diffEventId, setDiffEventId] = useState<string | null>(null);
  const paging = useRef<AbortController | null>(null);

  const cancelPaging = useCallback(() => {
    paging.current?.abort();
    paging.current = null;
  }, []);
  useEffect(() => {
    setDraft(filters);
    setDiffEventId(null);
    setLoadingMore(false);
    return cancelPaging;
  }, [filters, cancelPaging]);

  const query = (cursor?: string): AuditQueryParams => ({ ...filters, limit: AUDIT_PAGE_SIZE, cursor });
  // Two resources so "Verify chain" re-checks integrity without refetching the log (#444).
  const events = useResource((signal) => api.auditSearch(query(), { signal }), [filterKey]);
  const integrityResource = useResource((signal) => api.auditIntegrity({ signal }), [], { onError });
  const items: AuditEvent[] = events.data?.items ?? [];
  const nextCursor = events.data?.next_cursor;
  const integrity: AuditIntegrityReport | null = integrityResource.loading || integrityResource.error
    ? null : integrityResource.data ?? null;
  const refreshIntegrity = integrityResource.reload;

  const applyFilters = (next: AuditFilters) => {
    const key = filtersToSearch(next);
    if (key === filterKey) {
      setDraft(filters);
      return;
    }
    cancelPaging();
    replaceLocation(`${pathname}${key}`);
  };

  const submitFilters = (event: FormEvent) => {
    event.preventDefault();
    if (!invalidId && !invalidRange) applyFilters(draft);
  };

  const clearFilters = () => {
    setDraft({});
    applyFilters({});
  };

  const loadMore = async () => {
    if (!nextCursor || paging.current || events.loading) return;
    const request = new AbortController();
    paging.current = request;
    setLoadingMore(true);
    try {
      const page = await api.auditSearch(query(nextCursor), { signal: request.signal });
      if (request.signal.aborted) return;
      events.setData((previous) => previous?.next_cursor === nextCursor
        ? { ...page, items: [...previous.items, ...page.items] }
        : previous);
    } catch (err) {
      if (!request.signal.aborted) onError(err);
    } finally {
      if (paging.current === request) {
        paging.current = null;
        setLoadingMore(false);
      }
    }
  };

  const closeDiff = useCallback(() => setDiffEventId(null), []);

  const applyRetention = async (confirmation: RetentionConfirmation) => {
    setShowRetention(false);
    await run(setBusy, setError, async () => {
      try {
        setRetentionResult(await api.applyAuditRetention(confirmation));
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          setError(t('audit.retention_confirm.changed'));
          return;
        }
        throw error;
      }
      cancelPaging();
      setLoadingMore(false);
      events.setData(undefined);
      await Promise.all([events.reload(), integrityResource.reload()]);
    }, t);
  };

  const setDraftValue = (key: AuditFilterKey, value: string) =>
    setDraft((current) => ({ ...current, [key]: value || undefined }));
  const eventTypeOptions = Array.from(new Set(items.map((item) => item.event_type))).sort();
  const actorTypes = Array.from(new Set(['user', 'api_token', 'worker', 'system', ...items.map((item) => item.actor_type)])).sort();
  const outcomes = new Set<string>(OUTCOMES);
  for (const item of items) outcomes.add(item.outcome);
  if (draft.outcome) outcomes.add(draft.outcome);
  const filtersActive = filterKey !== '';
  const exportEnabled = !draftPending && !invalidId && !invalidRange && !busy && !events.loading && !events.error;
  const exportLabel = filtersActive ? t('audit.export_filtered') : t('audit.export_csv');
  const timeLabel = `${t('audit.col_time')} (UTC)`;

  return (
    <section className="page audit-page">
      <PageHeader title={t('audit.title')}>
        <div className="toolbar">
          <Button variant="secondary" icon={<Shield size={16} />} onClick={refreshIntegrity} disabled={integrityResource.loading}>
            {integrityResource.loading ? t('generic.loading') : t('audit.verify_chain')}
          </Button>
          {canManageSettings && (
            <ActionButton
              icon={<Archive />}
              label={t('audit.preview_retention')}
              busy={busy}
              onClick={() => { setRetentionResult(null); setShowRetention(true); }}
            />
          )}
        </div>
      </PageHeader>
      <form className="advanced-filter-panel audit-filters" role="search" aria-label={t('audit.filter.label')} onSubmit={submitFilters}>
        <FormField label={t('audit.filter.actor')}>
          <input type="text" value={draft.actor ?? ''} onChange={(event) => setDraftValue('actor', event.target.value)} />
        </FormField>
        <FormField label={t('audit.filter.actor_type')}>
          <input
            type="text"
            list="audit-actor-types"
            value={draft.actor_type ?? ''}
            onChange={(event) => setDraftValue('actor_type', event.target.value)}
          />
          <datalist id="audit-actor-types">
            {actorTypes.map((type) => <option key={type} value={type} />)}
          </datalist>
        </FormField>
        <FormField label={t('audit.filter.event_type')}>
          <input
            type="text"
            list="audit-event-types"
            value={draft.event_type ?? ''}
            onChange={(event) => setDraftValue('event_type', event.target.value)}
          />
          <datalist id="audit-event-types">
            {eventTypeOptions.map((type) => <option key={type} value={type} />)}
          </datalist>
        </FormField>
        <FormField label={t('audit.filter.document')} htmlFor="audit-document" error={invalidId ? t('inventory.invalid_id') : undefined}>
          <input
            id="audit-document"
            type="text"
            inputMode="numeric"
            value={draft.document_id ?? ''}
            onChange={(event) => setDraftValue('document_id', event.target.value)}
          />
        </FormField>
        <FormField label={t('audit.filter.outcome')}>
          <select value={draft.outcome ?? ''} onChange={(event) => setDraftValue('outcome', event.target.value)}>
            <option value="">{t('inventory.filter.any')}</option>
            {Array.from(outcomes, (outcome) => <option key={outcome} value={outcome}>{statusLabel(outcome, t)}</option>)}
          </select>
        </FormField>
        <FormField label={`${t('audit.filter.from')} (UTC)`}>
          <input type={dateFieldType(filters.from)} value={draft.from ?? ''} onChange={(event) => setDraftValue('from', event.target.value)} />
        </FormField>
        <FormField label={`${t('audit.filter.to')} (UTC)`} htmlFor="audit-to" error={invalidRange ? t('audit.invalid_range') : undefined}>
          <input id="audit-to" type={dateFieldType(filters.to)} value={draft.to ?? ''} onChange={(event) => setDraftValue('to', event.target.value)} />
        </FormField>
        <div className="toolbar">
          <button type="submit" className="primary-button" disabled={invalidId || invalidRange}>
            <Filter size={16} aria-hidden="true" /> {t('audit.filter.apply')}
          </button>
          {draftPending && (
            <button type="button" className="chip-button" onClick={() => setDraft(filters)}>
              {t('generic.cancel')}
            </button>
          )}
          {filtersActive && (
            <button type="button" className="chip-button" onClick={clearFilters}>
              <X size={14} aria-hidden="true" /> {t('inventory.clear_filters')}
            </button>
          )}
          {exportEnabled ? (
            <a className="button-link audit-download" href={`/api/audit/export.csv${filterKey}`}>
              <FileText size={16} aria-hidden="true" /> {exportLabel}
            </a>
          ) : (
            <Button className="audit-download" variant="secondary" type="button" disabled icon={<FileText size={16} aria-hidden="true" />}>
              {exportLabel}
            </Button>
          )}
        </div>
        {draftPending && !invalidId && !invalidRange && <p className="field-hint audit-filter-note" role="status">{t('audit.filter.pending')}</p>}
      </form>
      {integrity && (
        <div
          className={`connection-feedback ${integrity.ok ? 'success' : 'error'}`}
          role={integrity.ok ? 'status' : 'alert'}
          aria-live={integrity.ok ? 'polite' : 'assertive'}
        >
          <header>
            {integrity.ok ? <Check size={16} /> : <X size={16} />}
            <strong>{integrity.ok ? t('audit.chain_verified') : t('audit.chain_problem')}</strong>
          </header>
          <p>
            {t('audit.checked_events', { count: formatNumber(integrity.checked_events) })}
            {` ${t('audit.hash_coverage', {
              v1: formatNumber(integrity.v1_events),
              v2: formatNumber(integrity.v2_events)
            })}`}
            {integrity.legacy_events > 0 ? ` ${t('audit.legacy_events', { count: formatNumber(integrity.legacy_events) })}` : ''}
            {integrity.legacy_precision_events > 0 ? ` ${t('audit.legacy_precision_events', { count: formatNumber(integrity.legacy_precision_events) })}` : ''}
            {integrity.broken_reason ? ` ${integrity.broken_reason}` : ''}
          </p>
        </div>
      )}
      {retentionResult && (
        <div className="connection-feedback success" role="status" aria-live="polite">
          <header><Check size={16} /><strong>{t('audit.retention_applied')}</strong></header>
          <p>
            {t('audit.retention_summary', {
              runs: formatNumber(retentionResult.pipeline_runs_deleted),
              jobs: formatNumber(retentionResult.jobs_deleted),
              calls: formatNumber(retentionResult.provider_calls_deleted),
              snapshots: formatNumber(retentionResult.dashboard_snapshots_deleted),
              artifacts: formatNumber(retentionResult.ai_artifacts_deleted),
              events: formatNumber(retentionResult.audit_events_deleted),
              ocr_pages: formatNumber(retentionResult.ocr_page_cache_deleted)
            })}
          </p>
        </div>
      )}
      {events.loading && items.length === 0 && <LoadingState compact />}
      {events.error != null && <ErrorState title={localizedErrorMessage(events.error, t)} onRetry={() => void events.reload()} />}
      <div className="table-wrap data-table" hidden={items.length === 0}>
        <table aria-busy={events.loading} aria-label={t('audit.title')}>
          <thead>
            <tr>
              <th>{timeLabel}</th>
              <th>{t('audit.col_event')}</th>
              <th>{t('audit.col_actor')}</th>
              <th>{t('audit.col_document')}</th>
              <th>{t('audit.col_outcome')}</th>
              <th>{t('audit.col_changes')}</th>
              <th>{t('audit.col_hash')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td data-label={timeLabel}><time dateTime={item.created_at} title={item.created_at}>{formatTime(item.created_at)}</time></td>
                <td data-label={t('audit.col_event')}>{item.event_type}</td>
                <td data-label={t('audit.col_actor')}>
                  <span>{item.actor_username || item.actor_id || '–'}<small className="actor-type">{item.actor_type}</small></span>
                </td>
                <td data-label={t('audit.col_document')}>{item.paperless_document_id || '-'}</td>
                <td data-label={t('audit.col_outcome')}><Status value={item.outcome} /></td>
                <td data-label={t('audit.col_changes')}>
                  {item.has_changes ? (
                    <button
                      type="button"
                      className="chip-button"
                      aria-label={t('audit.show_changes_for', { event: item.event_type, time: `${formatTime(item.created_at)} UTC` })}
                      onClick={() => setDiffEventId(item.id)}
                    >
                      {t('audit.show_changes')}
                    </button>
                  ) : '-'}
                </td>
                <td data-label={t('audit.col_hash')}>{item.event_hash ? `v${item.hash_version ?? 1}:${item.event_hash.slice(0, 12)}...` : t('audit.hash_legacy')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!events.loading && events.error == null && items.length === 0 && (
        <EmptyState message={t('audit.empty')} />
      )}
      {nextCursor && (
        <div className="toolbar">
          <ActionButton icon={<ChevronDown />} label={t('audit.load_more')} busy={loadingMore} disabled={draftPending || busy} onClick={loadMore} />
        </div>
      )}
      {diffEventId && <AuditDiffDrawer eventId={diffEventId} onClose={closeDiff} />}
      {canManageSettings && showRetention && (
        <RetentionDialog onConfirm={applyRetention} onCancel={() => setShowRetention(false)} />
      )}
    </section>
  );
}
