import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquare, RotateCcw, X } from 'lucide-react';
import {
  api,
  isApiError,
  type InventoryItem,
  type MetadataTrace,
  type Stage,
} from '../api/client';
import { languageOptions } from '../data/worldLanguages';
import { parseDocumentId } from '../lib/documentId';
import { replaceLocation, routePath, useLocation } from '../lib/router';
import { ErrorState } from '../lib/states';
import { useI18n } from '../i18n/I18nProvider';
import { localizedErrorMessage, run } from '../lib/ui';
import { useConfirm } from '../lib/ConfirmDialog';
import { useResource } from '../lib/useResource';
import { WORKFLOW_STAGES, manualRunEffect, workflowStages, workflowStageLabel } from '../lib/workflow';
import { AdvancedPanel, type InventoryFacets } from './AdvancedPanel';
import { AppliedFilters } from './AppliedFilters';
import { DiagnoseDrawer } from './DiagnoseDrawer';
import { DuplicatesPanel } from './DuplicatesPanel';
import { InventoryFiltersBar } from './InventoryFiltersBar';
import { InventoryPagination } from './InventoryPagination';
import { InventoryTable } from './InventoryTable';
import { SavedViewsBar } from './SavedViewsBar';
import {
  PAGE_SIZE,
  filtersToParams,
  filtersToUrl,
  parseFiltersFromSearch,
  type Filters,
} from './types';

/** The chat accepts at most this many document ids as a filter (#449). */
const MAX_CHAT_DOCUMENTS = 50;
const MAX_RERUN_DOCUMENTS = 500;

type PagePosition = { before_id: number } | { offset: number };
type InventoryWorkflow = Pick<Awaited<ReturnType<typeof api.inventory>>,
  'workflow_revision' | 'workflow_mode' | 'workflow_dry_run' | 'enabled_stages'>;

function followingPage(data: Awaited<ReturnType<typeof api.inventory>>): PagePosition | null {
  if (!data.items.length || data.next_before_id === null) return null;
  if (data.next_before_id != null) return { before_id: data.next_before_id };
  // An API from before cursor pagination returns only the offset and total.
  const offset = data.offset + data.items.length;
  return offset < data.total ? { offset } : null;
}

type InventoryProps = {
  setError: (error: string | null) => void;
  /** Open the chat scoped to these documents; omitted without chat permission (#449). */
  onAskInChat?: (documentIds: number[]) => void;
};

export function Inventory(props: InventoryProps) {
  const { t } = useI18n();
  const { search } = useLocation();
  const filters = useMemo(() => parseFiltersFromSearch(search), [search]);
  if (!filters) {
    return (
      <section className="page inventory-page">
        <header className="page-header">
          <h2>{t('inventory.title')}</h2>
          <button className="secondary-button" onClick={() => replaceLocation(routePath('inventory'))}>
            <X size={14} aria-hidden="true" /> {t('inventory.clear_filters')}
          </button>
        </header>
        <ErrorState title={t('inventory.invalid_filters')} />
      </section>
    );
  }
  return <InventoryResults {...props} filters={filters} />;
}

// The applied filters live in the URL. Back, Forward and same-tab navigation
// must all update the list, even when the page never unmounts.
function setFilters(next: React.SetStateAction<Filters>) {
  const current = parseFiltersFromSearch(window.location.search);
  if (!current) return;
  const filters = typeof next === 'function' ? next(current) : next;
  replaceLocation(`${routePath('inventory')}${filtersToUrl(filters)}`);
}

function InventoryResults({ setError, onAskInChat, filters }: InventoryProps & { filters: Filters }) {
  const { t, locale, formatNumber } = useI18n();
  const [viewsOpen, setViewsOpen] = useState(false);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [workflow, setWorkflow] = useState<InventoryWorkflow>({});
  const [workflowChanged, setWorkflowChanged] = useState(false);
  const stages = useMemo(() => workflowStages(workflow.enabled_stages), [workflow.enabled_stages]);
  const revision = workflow.workflow_revision;
  const mode = workflow.workflow_mode;
  const dryRun = Boolean(workflow.workflow_dry_run);
  // A later page or one row refresh must not silently change how an earlier
  // selection will run. Only a complete reload can adopt a different revision.
  const sameWorkflow = useCallback((data: InventoryWorkflow) => {
    if (data.workflow_revision === revision) return true;
    setWorkflowChanged(true);
    return false;
  }, [revision]);
  const [total, setTotal] = useState<number>(0);
  const [nextPage, setNextPage] = useState<PagePosition | null>(null);
  const [inventoryChanged, setInventoryChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const appliedSearch = filters.id != null ? String(filters.id) : (filters.q ?? '');
  const [draftSearch, setDraftSearch] = useState<string | null>(null);
  const searchText = draftSearch ?? appliedSearch;
  const searchPending = searchText.trim() !== appliedSearch.trim();
  const invalidId = searchPending && /^\d+$/.test(searchText.trim()) && parseDocumentId(searchText) === null;
  useEffect(() => setDraftSearch(null), [appliedSearch]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [diagnoseDocumentId, setDiagnoseDocumentId] = useState<number | null>(null);
  // Reopening the same document also invalidates the previous request.
  const diagnoseRequest = useRef(0);
  const [diagnoseTrace, setDiagnoseTrace] = useState<MetadataTrace | null>(null);
  const [diagnoseBusy, setDiagnoseBusy] = useState(false);
  const [diagnoseMissing, setDiagnoseMissing] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [statusOutdated, setStatusOutdated] = useState(false);
  // #429: a failed first-page load is shown as an error state, not "no results".
  const [loadError, setLoadError] = useState<string | null>(null);
  // #426: per-row pending state; the ref blocks a double click synchronously.
  const rowActionsInFlight = useRef(new Set<number>());
  const [pendingRows, setPendingRows] = useState<ReadonlySet<number>>(() => new Set());
  const { confirm, dialog: confirmDialog } = useConfirm();
  const languages = useMemo(() => languageOptions(locale), [locale]);
  // #447: correspondent / document type vocabularies for the filter pickers,
  // from the synced Paperless mirror. Optional: on failure the pickers just
  // offer "any" / "not set".
  const facets = useResource(
    (signal): Promise<InventoryFacets> =>
      Promise.all([api.paperlessCorrespondents({ signal }), api.paperlessDocumentTypes({ signal })]).then(
        ([correspondents, documentTypes]) => ({
          correspondents: correspondents.items,
          document_types: documentTypes.items
        })
      ),
    []
  );

  // #447: apply a saved view — replace the filters and the search box text.
  const applyFilters = useCallback((next: Filters) => {
    setDraftSearch(null);
    setFilters(next);
  }, []);

  const visibleDocumentIds = useMemo(
    () => new Set(items.map((item) => item.paperless_document_id)),
    [items]
  );
  const visibleSelected = useMemo(
    () => new Set(Array.from(selected).filter((documentId) => visibleDocumentIds.has(documentId))),
    [selected, visibleDocumentIds]
  );

  // Monotonic request id: a slower earlier response (e.g. after a fast filter
  // change) must never overwrite the result of a newer in-flight request.
  const requestIdRef = useRef(0);

  const loadFirst = useCallback(() => {
    const requestId = ++requestIdRef.current;
    // A first-page load replaces the query result. Remove the old snapshot
    // immediately so it cannot be selected or paginated while refresh is in
    // flight.
    setSelected(new Set());
    setItems([]);
    setTotal(0);
    setNextPage(null);
    setInventoryChanged(false);
    setWorkflowChanged(false);
    setNotice(null);
    setStatusOutdated(false);
    setLoading(true);
    setLoadError(null);
    return api
      .inventory({ ...filtersToParams(filters), offset: 0, limit: PAGE_SIZE })
      .then((data) => {
        if (requestId !== requestIdRef.current) return;
        setItems(data.items);
        setWorkflow({
          workflow_revision: data.workflow_revision,
          enabled_stages: data.enabled_stages,
          workflow_mode: data.workflow_mode,
          workflow_dry_run: data.workflow_dry_run
        });
        setTotal(data.total);
        setNextPage(followingPage(data));
        // The operator may have selected an old row while the refresh was in
        // flight. The replacing response defines a new selection context.
        setSelected(new Set());
      })
      .catch((err) => {
        if (requestId !== requestIdRef.current) return;
        const message = localizedErrorMessage(err, t);
        setLoadError(message);
      })
      .finally(() => {
        // Only the newest in-flight request may clear the loading flag, so a
        // stale earlier response can't hide the spinner for a pending newer one.
        if (requestId === requestIdRef.current) setLoading(false);
      });
  }, [filters, t]);

  const loadMore = useCallback(() => {
    if (!nextPage) return;
    // Appending a page retains the current query and in-flight row actions.
    const requestId = requestIdRef.current;
    return api
      .inventory({ ...filtersToParams(filters), ...nextPage, limit: PAGE_SIZE })
      .then((data) => {
        if (requestId !== requestIdRef.current || !sameWorkflow(data)) return;
        setItems((prev) => {
          const ids = new Set(prev.map((item) => item.paperless_document_id));
          return [...prev, ...data.items.filter((item) => !ids.has(item.paperless_document_id))];
        });
        if (data.total !== total) setInventoryChanged(true);
        setTotal(data.total);
        setNextPage(followingPage(data));
      })
      .catch((err) => {
        if (requestId !== requestIdRef.current) return;
        setError(localizedErrorMessage(err, t));
      });
  }, [filters, nextPage, sameWorkflow, total, setError, t]);

  useEffect(() => {
    // Query changes are result boundaries. Invalidate requests and remove the
    // old snapshot before the debounced first-page request starts; otherwise
    // an old load-more response could overtake it and append across contexts.
    ++requestIdRef.current;
    setSelected(new Set());
    setItems([]);
    setTotal(0);
    setNextPage(null);
    setInventoryChanged(false);
    setNotice(null);
    setStatusOutdated(false);
    setLoading(true);
    // Debounce filter-driven reloads so rapid changes (date pickers, toggles)
    // collapse into one 500-row query instead of firing per change. The
    // request-id guard in loadFirst still protects against out-of-order
    // responses. (#277)
    const handle = window.setTimeout(() => {
      void loadFirst();
    }, 300);
    return () => window.clearTimeout(handle);
  }, [filters, loadFirst]);

  const commitSearch = () => {
    if (invalidId) return;
    setDraftSearch(null);
    if (!searchPending) return;
    const trimmed = searchText.trim();
    const id = parseDocumentId(trimmed) ?? undefined;
    setFilters((current) => ({ ...current, id, q: id ? undefined : trimmed || undefined }));
  };

  // Re-fetch just one document and patch it into the loaded list, keeping
  // every loaded page, the selection and the scroll position (#426).
  const refreshRow = useCallback(async (documentId: number) => {
    const contextId = requestIdRef.current;
    try {
      const data = await api.inventory({ ...filtersToParams(filters), id: documentId, offset: 0, limit: 1 });
      // A query change in the meantime replaced the list; do not patch it.
      if (contextId !== requestIdRef.current || !sameWorkflow(data)) return;
      const fresh = data.items.find((item) => item.paperless_document_id === documentId);
      if (!fresh) {
        // The document can leave the current filter when its status changes.
        setItems((current) => current.filter((item) => item.paperless_document_id !== documentId));
        setSelected((current) => {
          const next = new Set(current);
          next.delete(documentId);
          return next;
        });
        setTotal((current) => Math.max(0, current - 1));
        return;
      }
      setItems((current) =>
        current.map((item) => (item.paperless_document_id === documentId ? fresh : item))
      );
    } catch {
      // The trigger succeeded. Keep the old row and do not suggest rerunning it.
      if (contextId === requestIdRef.current) setStatusOutdated(true);
    }
  }, [filters, sameWorkflow]);

  const triggerRow = useCallback(
    async (documentId: number, stages: Stage[]) => {
      if (workflowChanged || rowActionsInFlight.current.has(documentId)) return;
      rowActionsInFlight.current.add(documentId);
      setPendingRows(new Set(rowActionsInFlight.current));
      setNotice(null);
      const context = requestIdRef.current;
      try {
        const result = await api.triggerDocument(documentId, stages, revision);
        if (context !== requestIdRef.current) return;
        setNotice(t(result.created ? 'inventory.trigger_queued' : 'inventory.trigger_reused', { id: documentId }));
        await refreshRow(documentId);
      } catch (err) {
        if (context !== requestIdRef.current) return;
        if (isApiError(err) && err.status === 409) {
          setWorkflowChanged(true);
          return;
        }
        setError(localizedErrorMessage(err, t));
      } finally {
        rowActionsInFlight.current.delete(documentId);
        setPendingRows(new Set(rowActionsInFlight.current));
      }
    },
    [refreshRow, revision, setError, t, workflowChanged]
  );

  const triggerOcr = useCallback((documentId: number) => void triggerRow(documentId, ['ocr']), [triggerRow]);
  const triggerMetadata = useCallback((documentId: number) => void triggerRow(documentId, ['metadata']), [triggerRow]);
  const triggerPipeline = useCallback(
    (documentId: number) => void triggerRow(documentId, ['ocr', 'metadata']),
    [triggerRow]
  );

  const toggleSelect = useCallback((documentId: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(documentId)) {
        next.delete(documentId);
      } else {
        next.add(documentId);
      }
      return next;
    });
  }, []);

  const allOnPageSelected = items.length > 0 && items.every((item) => visibleSelected.has(item.paperless_document_id));

  const toggleSelectAll = useCallback(() => {
    setSelected((prev) => {
      const everySelected = items.length > 0 && items.every((item) => prev.has(item.paperless_document_id));
      if (everySelected) {
        const next = new Set(prev);
        items.forEach((item) => next.delete(item.paperless_document_id));
        return next;
      }
      const next = new Set(prev);
      items.forEach((item) => next.add(item.paperless_document_id));
      return next;
    });
  }, [items]);

  // Refresh the rows that are already loaded in place (same range), without
  // emptying the list first, so pages and scroll position survive (#426).
  const refreshLoaded = useCallback(async (context: number) => {
    if (requestIdRef.current !== context) return;
    const requestId = ++requestIdRef.current;
    const rows = new Map<number, InventoryItem>();
    const target = Math.max(items.length, PAGE_SIZE);
    let position: PagePosition | null = { offset: 0 };
    let count = 0;
    let changed = false;
    try {
      while (position && rows.size < target) {
        const data = await api.inventory({
          ...filtersToParams(filters), ...position, limit: Math.min(PAGE_SIZE, target - rows.size)
        });
        if (requestId !== requestIdRef.current || !sameWorkflow(data)) return;
        if (rows.size && count !== data.total) changed = true;
        count = data.total;
        const previousSize = rows.size;
        for (const item of data.items) rows.set(item.paperless_document_id, item);
        position = followingPage(data);
        if (rows.size === previousSize) break;
      }
      setItems([...rows.values()]);
      setTotal(count);
      setNextPage(position);
      setInventoryChanged(changed);
      setStatusOutdated(false);
    } catch (err) {
      if (requestId === requestIdRef.current) setError(localizedErrorMessage(err, t));
    }
  }, [filters, items.length, sameWorkflow, setError, t]);

  const rerunSelected = useCallback(async () => {
    // Only IDs in the rendered result may reach the bulk endpoint, even if a
    // future state-management regression leaves a hidden ID in `selected`.
    const ids = Array.from(visibleSelected);
    if (workflowChanged || searchPending || !stages.length || ids.length === 0 || ids.length > MAX_RERUN_DOCUMENTS) return;
    const context = requestIdRef.current;
    // #417: bulk re-run queues AI work for every selected document.
    const confirmed = await confirm({
      title: t('inventory.rerun_confirm.title', { count: formatNumber(ids.length) }),
      description: t('inventory.rerun_confirm.description', { steps: workflowStageLabel(stages, t) }),
      confirmLabel: t('inventory.rerun_selected'),
      details: mode && <p>{manualRunEffect(mode, dryRun, t)}</p>,
      tone: mode === 'full_auto' && !dryRun ? 'danger' : 'default'
    });
    if (!confirmed || requestIdRef.current !== context) return;
    setNotice(null);
    await run(setBusy, setError, async () => {
      const result = await api.bulkRerun(ids, stages, revision).catch((error) => {
        if (!isApiError(error) || error.status !== 409) throw error;
        if (requestIdRef.current === context) setWorkflowChanged(true);
        return null;
      });
      if (!result || requestIdRef.current !== context) return;
      setSelected(new Set());
      setNotice(t('inventory.rerun_done', { count: formatNumber(result.created), reused: formatNumber(result.reused) }));
      await refreshLoaded(context);
    }, t);
  }, [visibleSelected, stages, revision, mode, dryRun, workflowChanged, searchPending, confirm, refreshLoaded, setError, t]);

  const openDiagnose = useCallback(
    async (documentId: number) => {
      const request = ++diagnoseRequest.current;
      setDiagnoseDocumentId(documentId);
      setDiagnoseTrace(null);
      setDiagnoseMissing(false);
      setDiagnoseBusy(true);
      try {
        const trace = await api.inventoryMetadataTrace(documentId);
        // Opening diagnose for B while A's slower trace is still in flight must
        // not render A's trace under B's header. (#272)
        if (diagnoseRequest.current !== request) return;
        setDiagnoseTrace(trace);
      } catch (err) {
        if (diagnoseRequest.current !== request) return;
        // The trace endpoint answers 404 when the document has no metadata run yet. (#432)
        if (isApiError(err) && err.status === 404) {
          setDiagnoseMissing(true);
        } else {
          setError(localizedErrorMessage(err, t));
          setDiagnoseDocumentId(null);
        }
      } finally {
        if (diagnoseRequest.current === request) {
          setDiagnoseBusy(false);
        }
      }
    },
    [setError, t]
  );

  const closeDiagnose = useCallback(() => {
    ++diagnoseRequest.current;
    setDiagnoseDocumentId(null);
    setDiagnoseTrace(null);
    setDiagnoseMissing(false);
  }, []);

  const hasMore = nextPage !== null;
  const changed = inventoryChanged || (!hasMore && items.length !== total);

  return (
    <section className="page inventory-page">
      <header className="page-header">
        <h2>{t('inventory.title')}</h2>
        {!loadError && !loading && (
          <span className="inventory-count">
            {changed
              ? t('inventory.loaded_count', { shown: formatNumber(items.length) })
              : t('inventory.count_label', { shown: formatNumber(items.length), total: formatNumber(total) })}
          </span>
        )}
      </header>

      <div className="inventory-tools card" data-views-open={viewsOpen}>
        <InventoryFiltersBar
          filters={filters}
          setFilters={setFilters}
          searchText={searchText}
          setSearchText={setDraftSearch}
          searchPending={searchPending}
          invalidId={invalidId}
          commitSearch={commitSearch}
          busy={busy}
          setBusy={setBusy}
          setError={setError}
          reload={loadFirst}
          viewsOpen={viewsOpen}
          setViewsOpen={setViewsOpen}
          advancedOpen={advancedOpen}
          setAdvancedOpen={setAdvancedOpen}
          duplicatesOpen={duplicatesOpen}
          setDuplicatesOpen={setDuplicatesOpen}
        />

        <SavedViewsBar filters={filters} applyFilters={applyFilters} searchPending={searchPending} setError={setError} />
        <AppliedFilters filters={filters} setFilters={setFilters} languages={languages} facets={facets.data ?? null} />
      </div>

      {advancedOpen && (
        <AdvancedPanel filters={filters} setFilters={setFilters} languages={languages} facets={facets.data ?? null} />
      )}

      {duplicatesOpen && <DuplicatesPanel setError={setError} />}

      {workflowChanged && (
        <div className="toolbar inventory-selection-bar" role="alert">
          <span>{t('inventory.workflow_changed')}</span>
          <button className="secondary-button" disabled={busy} onClick={() => void loadFirst()}>
            <RotateCcw size={16} aria-hidden="true" /> {t('generic.reload')}
          </button>
        </div>
      )}
      <div className="toolbar inventory-selection-bar" data-active={!workflowChanged && visibleSelected.size > 0}>
        <button
          className="primary-button"
          disabled={workflowChanged || !stages.length || busy || searchPending || visibleSelected.size === 0 || visibleSelected.size > MAX_RERUN_DOCUMENTS}
          onClick={() => void rerunSelected()}
        >
          <RotateCcw size={16} /> {t('inventory.rerun_selected')}
        </button>
        {onAskInChat && (
          <button
            className="secondary-button"
            disabled={searchPending || visibleSelected.size === 0 || visibleSelected.size > MAX_CHAT_DOCUMENTS}
            title={t('inventory.ask_in_chat_hint', { max: MAX_CHAT_DOCUMENTS })}
            onClick={() => onAskInChat(Array.from(visibleSelected).sort((a, b) => a - b))}
          >
            <MessageSquare size={16} /> {t('inventory.ask_in_chat')}
          </button>
        )}
        <small className="field-hint">{t('inventory.selected_count', { count: visibleSelected.size })}</small>
        {stages.length < WORKFLOW_STAGES.length && (
          <small className="field-hint">{t('workflow.steps.title')} · {workflowStageLabel(stages, t)}</small>
        )}
        {visibleSelected.size > MAX_RERUN_DOCUMENTS && (
          <small role="status">{t('inventory.rerun_limit', { max: MAX_RERUN_DOCUMENTS })}</small>
        )}
        {visibleSelected.size > 0 && (
          <button className="chip-button" onClick={() => setSelected(new Set())}>
            <X size={14} /> {t('inventory.clear_selection')}
          </button>
        )}
      </div>
      <div className="inline-notice inventory-notice" role="status">
        {notice}
        {statusOutdated && <span> {t('inventory.status_outdated')}</span>}
      </div>

      <InventoryTable
        items={items}
        loading={loading}
        loadError={loadError}
        onRetry={() => void loadFirst()}
        pendingRows={pendingRows}
        queueDisabled={workflowChanged}
        selected={visibleSelected}
        allOnPageSelected={allOnPageSelected}
        onToggleSelect={toggleSelect}
        onToggleSelectAll={toggleSelectAll}
        languages={languages}
        onTriggerOcr={triggerOcr}
        onTriggerMetadata={stages.includes('metadata') ? triggerMetadata : undefined}
        onTriggerPipeline={stages.length === WORKFLOW_STAGES.length ? triggerPipeline : undefined}
        onDiagnose={openDiagnose}
      />

      {changed && !workflowChanged && (
        <div className="toolbar inventory-changed">
          <span role="status">{t('inventory.changed', { total: formatNumber(total) })}</span>
          <button className="secondary-button" disabled={busy} onClick={() => void loadFirst()}>
            {t('generic.reload')}
          </button>
        </div>
      )}
      <InventoryPagination
        hasMore={!workflowChanged && hasMore}
        busy={busy}
        setBusy={setBusy}
        setError={setError}
        loadMore={loadMore}
      />

      {diagnoseDocumentId != null && (
        <DiagnoseDrawer
          documentId={diagnoseDocumentId}
          trace={diagnoseTrace}
          busy={diagnoseBusy}
          missing={diagnoseMissing}
          onClose={closeDiagnose}
        />
      )}
      {confirmDialog}
    </section>
  );
}
