import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronLeft, ChevronRight, ListChecks, RefreshCw, Save, Wrench, X } from 'lucide-react';
import { api, isApiError, ReviewItem, Stage, type PaperlessNamedOption, type ReviewPage } from '../api/client';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { localizedErrorMessage, run } from '../lib/ui';
import { useConfirm } from '../lib/ConfirmDialog';
import { EmptyState, ErrorState, LoadingState } from '../lib/states';
import { stageLabel } from '../lib/format';
import { DebugContextDetails } from '../lib/DebugContextDetails';
import { SearchableSelect } from '../lib/SearchableSelect';
import { replaceLocation, routePath } from '../lib/router';
import { useUnsavedChangesGuard } from '../lib/unsavedChanges';
import { useResource } from '../lib/useResource';
import { confidenceLabel, validationWarnings } from '../lib/validationWarnings';
import { ReviewDetails } from './ReviewDetails';
import {
  RetryReviewDialog,
  ReviewPreview,
  ShortcutHelpButton,
  ShortcutHelpDialog,
  useReviewShortcuts,
  type ReviewShortcutAction
} from './ReviewTriage';

/** Synced Paperless names for the correspondent / document type select (#420). */
export type ReviewMetadataOptions = {
  correspondent: PaperlessNamedOption[];
  document_type: PaperlessNamedOption[];
};

export type ReviewPatchRecord = Record<string, unknown> & {
  standard_metadata?: Record<string, unknown>;
};

export type ReviewEditState = {
  title?: string;
  correspondent?: string;
  document_type?: string;
  created?: string;
};

// Grow a selection in steps of 100, but keep at most 500 cards mounted.
const REVIEW_PAGE_SIZE = 100;
const REVIEW_MAX_LIMIT = 500;
const EMPTY_REVIEWS: ReviewItem[] = [];
// Keep each decision request within the backend's batch safety limit (#455).
const REVIEW_BATCH_SIZE = 100;

/** DOM id of a review card; the target of `/reviews/<id>` deep links. */
function reviewAnchorId(id: string): string {
  return `review-${id}`;
}

// Keep form values on their original keyed cards, including drafts displaced
// by new arrivals during a refresh. Typing doesn't re-render the whole page.
function useTrackedReviews() {
  const [items, setItems] = useState<ReadonlyMap<string, ReviewItem>>(() => new Map());
  const track = useCallback((item: ReviewItem) => {
    setItems((current) => new Map(current).set(item.id, item));
    return () => setItems((current) => {
      const next = new Map(current);
      next.delete(item.id);
      return next;
    });
  }, []);
  return [items, track] as const;
}

async function refreshOnConflict<T>(action: () => Promise<T>, refresh: () => Promise<void>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (isApiError(err) && err.status === 409) await refresh();
    throw err;
  }
}

async function submitReview<T>(action: () => Promise<T>, refresh: () => Promise<void>): Promise<T> {
  const result = await refreshOnConflict(action, refresh);
  await refresh();
  return result;
}

export function Reviews({
  setError,
  setSuccess,
  focusReviewId: linkedId
}: {
  setError: (error: string | null) => void;
  setSuccess: (message: string | null) => void;
  /** Review to scroll to and focus, from a `/reviews/<id>` deep link (#424). */
  focusReviewId?: string;
}) {
  const { t } = useI18n();
  const focusReviewId = linkedId?.toLowerCase();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [stale, setStale] = useState(false);
  const requested = useRef({ limit: REVIEW_PAGE_SIZE, offset: 0 });
  const findDraft = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [draftIds, trackDraft] = useTrackedReviews();
  const [savingIds, trackSaving] = useTrackedReviews();
  useUnsavedChangesGuard(draftIds.size > 0);
  // #420: names for the id-based edit fields. Optional: without them (e.g.
  // no permission / not synced yet) the fields fall back to numeric input.
  const metadataResource = useResource<ReviewMetadataOptions | null>(
    async (signal) => {
      try {
        const [correspondents, documentTypes] = await Promise.all([
          api.paperlessCorrespondents({ signal }),
          api.paperlessDocumentTypes({ signal })
        ]);
        return { correspondent: correspondents.items, document_type: documentTypes.items };
      } catch {
        return null;
      }
    },
    []
  );
  const metadataOptions = metadataResource.data ?? null;
  // #445: keyboard triage state, help overlay and retry dialog.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [retryId, setRetryId] = useState<string | null>(null);

  // A reload supersedes the previous request, including a slow "Load more".
  // Keep the requested window separate from the last successful response so a
  // failed page change never relabels the cards currently on screen.
  const queue = useResource(async (signal) => {
    const { limit, offset } = requested.current;
    const located = findDraft.current;
    const focusId = located ?? (focusReviewId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(focusReviewId)
      ? focusReviewId : undefined);
    const result = await api.reviews(limit, { offset, focusId, signal });
    return { ...result, limit, located };
  }, [focusReviewId], {
    onSuccess(data) {
      findDraft.current = null;
      requested.current = { limit: data.limit, offset: data.offset ?? 0 };
      setStale(false);
      setMoving(false);
      const loadedIds = new Set(data.items.map((item) => item.id));
      setSelected((current) => {
        const next = current.filter((id) => loadedIds.has(id));
        return next.length === current.length ? current : next;
      });
    },
    onError: () => setStale(true)
  });
  const { loading, reload: load, data } = queue;
  const loaded = data !== undefined;
  const items = data?.items ?? EMPTY_REVIEWS;
  const total = data?.total ?? 0;
  const limit = data?.limit ?? REVIEW_PAGE_SIZE;
  const offset = data?.offset ?? 0;
  const loadError = queue.error == null ? null : localizedErrorMessage(queue.error, t);

  // Deep link: once the queue has loaded, bring the linked review into view
  // and move focus to it (once per id, so reloads don't steal focus).
  const focusedOnce = useRef<string | null>(null);
  useEffect(() => {
    if (!focusReviewId) {
      focusedOnce.current = null;
      return;
    }
    if (!loaded || focusedOnce.current === focusReviewId) return;
    const card = document.getElementById(reviewAnchorId(focusReviewId));
    if (!card) return;
    focusedOnce.current = focusReviewId;
    card.scrollIntoView?.({ block: 'start' });
    card.focus();
  }, [loaded, focusReviewId, items]);
  const focusMissing = loaded && Boolean(focusReviewId) && !items.some((item) => item.id === focusReviewId);

  const paginated = data?.offset !== undefined && (offset > 0 || data.has_more);
  const canGrow = offset === 0 && data?.has_more && limit < REVIEW_MAX_LIMIT;
  const autoFixLabel = t(paginated ? 'review.auto_fix_page' : 'review.auto_fix_all');

  // Selection as rendered: only ids that are visible right now (#418).
  const visibleIds = useMemo(() => new Set(items.map((item) => item.id)), [items]);
  const visibleSelected = selected.filter((id) => visibleIds.has(id));
  const cards = useMemo(() => {
    const displaced = Array.from(draftIds.values()).filter((item) => !visibleIds.has(item.id));
    return displaced.length ? [...displaced, ...items] : items;
  }, [items, draftIds, visibleIds]);
  const allSelected = items.length > 0 && visibleSelected.length === items.length;
  const firstDraft = cards.find((item) => draftIds.has(item.id));
  const protectedDocuments = new Set(
    cards.filter((item) => draftIds.has(item.id) || savingIds.has(item.id)).map((item) => item.paperless_document_id)
  );
  // A decision can succeed even when reloading the queue fails. Wait for a
  // fresh list before offering another decision on those stale cards.
  const queueLocked = busy || stale || moving;
  const bulkLocked = queueLocked || savingIds.size > 0;
  const batchDisabled = bulkLocked || visibleSelected.length === 0 || visibleSelected.some((id) => draftIds.has(id));
  const pagingDisabled = bulkLocked || loading || Boolean(firstDraft);

  const locateDraft = useCallback((id: string) => {
    findDraft.current = id;
    setMoving(true);
    setSelected([]);
    void load();
  }, [load]);

  function movePage(nextOffset: number) {
    if (pagingDisabled) return;
    setMoving(true);
    setSelected([]);
    setActiveId(null);
    heading.current?.scrollIntoView?.({ block: 'start' });
    heading.current?.focus({ preventScroll: true });
    requested.current = { limit, offset: Math.max(0, nextOffset) };
    if (focusReviewId) {
      // Dropping the detail segment triggers the resource's own reload.
      replaceLocation(routePath('reviews'));
    } else {
      void load();
    }
  }

  function loadMore() {
    if (pagingDisabled || !canGrow) return;
    requested.current = { limit: Math.min(limit + REVIEW_PAGE_SIZE, REVIEW_MAX_LIMIT), offset: 0 };
    void load();
  }

  const toggleSelected = useCallback((id: string) => {
    setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }, []);

  // A single-card decision removes that id from the selection immediately,
  // before the reload lands (#418).
  const onItemDecided = useCallback(
    (id: string) => {
      setSelected((current) => current.filter((item) => item !== id));
      return load();
    },
    [load]
  );

  const batch = async (decision: 'approve' | 'reject') => {
    const ids = visibleSelected;
    if (batchDisabled) return;
    // #417: batch decisions write to Paperless (approve) or discard AI work
    // (reject) for every selected item, so confirm with the exact count.
    const approve = decision === 'approve';
    const confirmed = await confirm({
      title: approve
        ? t('review.batch_confirm.approve_title', { count: ids.length })
        : t('review.batch_confirm.reject_title', { count: ids.length }),
      description: approve
        ? t('review.batch_confirm.approve_description', { count: ids.length })
        : t('review.batch_confirm.reject_description', { count: ids.length }),
      confirmLabel: approve ? t('review.approve_selected') : t('review.reject_selected'),
      tone: approve ? 'default' : 'danger'
    });
    if (!confirmed) return;
    await run(setBusy, setError, async () => {
      const failed: Array<{ id: string; error: string }> = [];
      try {
        for (let offset = 0; offset < ids.length; offset += REVIEW_BATCH_SIZE) {
          const result = await api.batchReview(ids.slice(offset, offset + REVIEW_BATCH_SIZE), decision);
          failed.push(...result.failed);
        }
        if (failed.length > 0) {
          setError(t('review.failed_batch', { count: failed.length, error: failed[0].error }));
        }
      } finally {
        // Earlier chunks may already have committed when a later request
        // fails. Always refresh so decided items cannot remain actionable.
        setSelected([]);
        await load();
      }
    }, t);
  };

  const autoFixAll = async () => {
    if (bulkLocked || firstDraft || items.length === 0) return;
    // Run the preview INSIDE the error wrapper. Previously it was awaited
    // before run(), so a failed preview escaped as an unhandled rejection —
    // no banner, no busy reset, the button just did nothing. (#266)
    await run(setBusy, setError, async () => {
      const ids = items.map((item) => item.id);
      const preview = await refreshOnConflict(() => api.autoFixReviewPreview(ids.length, ids), load);
      const count = preview.would_apply + preview.would_reject;
      const skipped = preview.skipped ? t('review.auto_fix_skipped', { count: preview.skipped }) : '';
      if (count === 0) {
        setSuccess(skipped || t('review.auto_fix_nothing'));
        return;
      }
      const confirmed = await confirm({
        title: t('review.auto_fix_confirm_title', { count }),
        description: t('review.auto_fix_confirm', { count }),
        confirmLabel: autoFixLabel,
        details: [
          t('review.auto_fix_confirm_breakdown', { apply: preview.would_apply, reject: preview.would_reject }),
          skipped
        ].filter(Boolean).join(' ')
      });
      if (!confirmed) return;
      const result = await submitReview(
        () => api.autoFixReviewBulk(preview.total_pending, preview.preview_token, ids),
        load
      );
      setSelected([]);
      // Positive outcome → success banner, not the red error box (#228).
      setSuccess(
        t('review.auto_fix_result', {
          applied: result.applied,
          rejected: result.rejected,
          errors: result.errors.length,
        })
      );
    }, t);
  };

  const focusCard = useCallback((id: string) => {
    setActiveId(id);
    const card = document.getElementById(reviewAnchorId(id));
    card?.scrollIntoView?.({ block: 'nearest' });
    card?.focus();
  }, []);

  useEffect(() => {
    if (data?.located) focusCard(data.located);
  }, [data, focusCard]);

  // #445: j/k move between cards, a/r/e act on the current card (through the
  // card's own buttons, so busy guards and error handling stay identical), ?
  // opens the help. Ignored while typing or while a dialog is open.
  const onShortcut = useCallback(
    (action: ReviewShortcutAction) => {
      if (action === 'help') {
        setHelpOpen(true);
        return;
      }
      if (items.length === 0) return;
      const currentIndex = items.findIndex((item) => item.id === activeId);
      if (action === 'next' || action === 'previous') {
        const nextIndex =
          currentIndex < 0
            ? 0
            : Math.min(Math.max(currentIndex + (action === 'next' ? 1 : -1), 0), items.length - 1);
        focusCard(items[nextIndex].id);
        return;
      }
      if (currentIndex < 0) return;
      const card = document.getElementById(reviewAnchorId(items[currentIndex].id));
      if (!card) return;
      if (action === 'edit') {
        card.querySelector<HTMLElement>('[data-review-edit] input')?.focus();
        return;
      }
      card.querySelector<HTMLButtonElement>(`[data-review-action="${action}"]`)?.click();
    },
    [activeId, focusCard, items]
  );
  useReviewShortcuts(!helpOpen && retryId === null, onShortcut);

  const onRetried = useCallback(
    async (id: string) => {
      setRetryId(null);
      setSuccess(t('review.retry.queued'));
      await onItemDecided(id);
    },
    [onItemDecided, setSuccess, t]
  );
  const closeRetry = useCallback(() => setRetryId(null), []);
  const closeHelp = useCallback(() => setHelpOpen(false), []);

  const autoFixOne = useCallback(
    async (id: string) => {
      await run(setBusy, setError, async () => {
        const result = await submitReview(() => api.autoFixReviewSingle(id), () => onItemDecided(id));
        // Positive outcome → success banner, not the red error box (#228).
        setSuccess(
          t('review.auto_fix_result', {
            applied: result.action === 'applied' ? 1 : 0,
            rejected: result.action === 'rejected' ? 1 : 0,
            errors: 0,
          })
        );
      }, t);
    },
    [onItemDecided, setError, setSuccess, t]
  );

  const pager = paginated && (
    <div className="review-pager">
      <button type="button" disabled={pagingDisabled || offset === 0} onClick={() => movePage(offset - limit)}>
        <ChevronLeft size={16} /> {t('review.newer')}
      </button>
      <span className="field-hint">
        {t('reviews.range', { first: offset + 1, last: offset + items.length, total })}
      </span>
      <button type="button" disabled={pagingDisabled || !data.has_more} onClick={() => movePage(offset + items.length)}>
        {t('review.older')} <ChevronRight size={16} />
      </button>
    </div>
  );

  return (
    <section className="page reviews-page">
      <header className="page-header">
        <h2 id="review-heading" tabIndex={-1} ref={heading}>{t('review.title')}</h2>
        <ShortcutHelpButton onClick={() => setHelpOpen(true)} t={t} />
      </header>
      {items.length > 0 && (
        <div className="toolbar review-toolbar" role="group" aria-labelledby="review-heading">
          <button disabled={queueLocked} onClick={() => setSelected(allSelected ? [] : items.map((item) => item.id))}>
            <ListChecks size={16} /> {allSelected ? t('review.clear_selection') : t('review.select_all')}
          </button>
          <button className="review-batch" disabled={batchDisabled} onClick={() => void batch('approve')}>
            <Check size={16} /> {t('review.approve_selected')}
          </button>
          <button className="review-batch" disabled={batchDisabled} onClick={() => void batch('reject')}>
            <X size={16} /> {t('review.reject_selected')}
          </button>
          <button disabled={bulkLocked || Boolean(firstDraft)} onClick={() => void autoFixAll()} title={autoFixLabel}>
            <Wrench size={16} /> {autoFixLabel}
          </button>
          {!paginated && <small className="field-hint">{t('reviews.count', { shown: items.length, total })}</small>}
          {visibleSelected.length > 0 && (
            <small className="field-hint">{t('review.selected_count', { count: visibleSelected.length })}</small>
          )}
          {firstDraft && (
            <button className="link-button" onClick={() => focusCard(firstDraft.id)}>
              {t('review.go_to_draft', { count: draftIds.size })}
            </button>
          )}
        </div>
      )}
      {pager}
      {focusMissing && (
        <p className="field-hint" role="status">
          {t('review.deep_link_missing')}
        </p>
      )}
      {!loading && loadError && (
        <ErrorState title={t('review.load_error')} detail={loadError} onRetry={() => void load()} />
      )}
      {items.length === 0 && loading && <LoadingState label={t('review.loading')} />}
      {cards.length === 0 && !loading && !loadError && <EmptyState message={t('review.empty')} />}
      {cards.length > 0 && (
        <div className="review-list" aria-busy={loading}>
          {cards.map((item) => (
            <ReviewCardMemo
              key={item.id}
              item={item}
              catalog={data?.catalog}
              displaced={!visibleIds.has(item.id) ? data?.located === item.id ? 'missing' : 'moved' : null}
              onLocate={locateDraft}
              selected={selected.includes(item.id)}
              focused={item.id === focusReviewId}
              active={item.id === activeId}
              queueLocked={queueLocked}
              retryLocked={protectedDocuments.has(item.paperless_document_id)}
              trackDraft={trackDraft}
              trackSaving={trackSaving}
              metadataOptions={metadataOptions}
              onSelect={toggleSelected}
              onDecided={onItemDecided}
              onAutoFix={autoFixOne}
              onActivate={setActiveId}
              onRetry={setRetryId}
              setError={setError}
              t={t}
            />
          ))}
        </div>
      )}
      {canGrow && (
        <div className="toolbar">
          <button disabled={pagingDisabled} onClick={loadMore}>
            <ChevronDown size={16} /> {t('inventory.load_more')}
          </button>
        </div>
      )}
      {items.length > 10 && pager}
      {confirmDialog}
      {helpOpen && <ShortcutHelpDialog onClose={closeHelp} t={t} />}
      {retryId && <RetryReviewDialog reviewId={retryId} onClose={closeRetry} onRetried={onRetried} t={t} />}
    </section>
  );
}

type ReviewCardProps = {
  item: ReviewItem;
  catalog?: ReviewPage['catalog'];
  displaced: 'moved' | 'missing' | null;
  onLocate: (id: string) => void;
  selected: boolean;
  focused: boolean;
  /** Current card of the keyboard triage (#445). */
  active: boolean;
  queueLocked: boolean;
  retryLocked: boolean;
  trackDraft: (item: ReviewItem) => () => void;
  trackSaving: (item: ReviewItem) => () => void;
  metadataOptions: ReviewMetadataOptions | null;
  onSelect: (id: string) => void;
  onDecided: (id: string) => Promise<void>;
  onAutoFix: (id: string) => void;
  onActivate: (id: string) => void;
  onRetry: (id: string) => void;
  setError: (error: string | null) => void;
  t: TFunction;
};

function ReviewCard({
  item,
  catalog,
  displaced,
  onLocate,
  selected,
  focused,
  active,
  queueLocked,
  retryLocked,
  trackDraft,
  trackSaving,
  metadataOptions,
  onSelect,
  onDecided,
  onAutoFix,
  onActivate,
  onRetry,
  setError,
  t
}: ReviewCardProps) {
  const { formatPercent } = useI18n();
  const patch = asReviewPatch(item.edited_patch ?? item.suggested_patch);
  const originalMetadata = asReviewPatch(asReviewPatch(item.suggested_patch)?.standard_metadata);
  const metadata = item.edited_patch
    ? { ...originalMetadata, suggested_name: undefined, suggested_date: undefined }
    : originalMetadata;
  const [edit, setEdit] = useState<ReviewEditState>(() => reviewEditStateFromPatch(patch));
  const [saving, setBusy] = useState(false);
  const busy = saving || queueLocked || Boolean(displaced);
  const [resolution, setResolution] = useState<{ current_fields: Record<string, unknown>; resolution_token: string } | null>(null);
  useEffect(() => { setResolution(null); }, [item.id, item.conflicted_at]);

  // Re-seed the edit form when the card shows another review or the server's
  // persisted patch changed. Keyed by the patch's content, not its object
  // identity: every queue reload delivers new objects, and resetting on those
  // would wipe in-progress edits. (#435)
  const patchKey = useMemo(() => JSON.stringify(item.edited_patch ?? item.suggested_patch ?? null), [item.edited_patch, item.suggested_patch]);
  const latestPatch = useRef(patch);
  latestPatch.current = patch;
  // The form was seeded from this suggestion on mount; only a later change
  // re-seeds it (a mount-time reset could clobber input typed before the
  // passive effect ran).
  const seededFor = useRef(`${item.id}\u0000${patchKey}`);
  useEffect(() => {
    const key = `${item.id}\u0000${patchKey}`;
    if (seededFor.current === key) return;
    seededFor.current = key;
    setEdit(reviewEditStateFromPatch(latestPatch.current));
  }, [item.id, patchKey]);

  const applyEdited = useCallback(async () => {
    if (!patch) {
      setError(t('review.patch_not_editable'));
      return;
    }
    const editedPatch = buildEditedReviewPatch(patch, edit);
    if (editedPatch === null) {
      setError(t('review.invalid_numeric_id'));
      return;
    }
    await run(setBusy, setError, async () => {
      await submitReview(
        async () => {
          if (resolution) await api.editReview(item.id, editedPatch, resolution.resolution_token);
          else await api.editReview(item.id, editedPatch);
          // A successful edit leaves the pending queue by design.
          setEdit(reviewEditStateFromPatch(patch));
        },
        () => onDecided(item.id)
      );
    }, t);
  }, [patch, edit, item.id, resolution, onDecided, setError, t]);

  // Wrap approve/reject in the shared busy guard so `disabled={busy}` actually
  // blocks a double-click — otherwise a second click fired a duplicate POST
  // before the reload removed the card. (#296)
  const approve = useCallback(
    () => run(setBusy, setError, async () => {
      await submitReview(
        () => resolution && patch
          ? api.editReview(item.id, patch, resolution.resolution_token)
          : api.approveReview(item.id),
        () => onDecided(item.id)
      );
    }, t),
    [item.id, patch, resolution, onDecided, setError, t]
  );

  const reject = useCallback(
    () => run(setBusy, setError, async () => {
      await submitReview(() => api.rejectReview(item.id), () => onDecided(item.id));
    }, t),
    [item.id, onDecided, setError, t]
  );

  const handleSelect = useCallback(() => onSelect(item.id), [onSelect, item.id]);

  const { messages: warnings } = validationWarnings(item.validation_warnings, t, formatPercent);
  const conflictFields = Array.isArray(item.conflict_fields)
    ? item.conflict_fields.filter((field): field is string => typeof field === 'string' && field.length > 0)
    : [];
  const rows = standardMetadataRows(item.stage, patch, metadata, t, metadataOptions);
  const original = reviewEditStateFromPatch(patch);
  const hasEdits = (Object.keys(edit) as (keyof ReviewEditState)[]).some((field) => edit[field] !== original[field]);
  useLayoutEffect(() => hasEdits ? trackDraft(item) : undefined, [hasEdits, item, trackDraft]);
  useLayoutEffect(() => saving ? trackSaving(item) : undefined, [saving, item, trackSaving]);

  return (
    <article
      id={reviewAnchorId(item.id)}
      tabIndex={-1}
      aria-current={active ? 'true' : undefined}
      onFocus={() => onActivate(item.id)}
      className={['review-item', focused ? 'review-item--focused' : '', active ? 'review-item--active' : ''].filter(Boolean).join(' ')}
    >
      <header>
        <label className="inline">
          <input type="checkbox" checked={selected} disabled={busy} onChange={handleSelect} />
          <span>
            <strong>{item.paperless_title || t('review.document', { id: item.paperless_document_id })}</strong>
            <span className="review-document-meta">
              {item.paperless_title && <span>#{item.paperless_document_id}</span>}
              <span>{stageLabel(item.stage as Stage, t) ?? item.stage}</span>
            </span>
          </span>
        </label>
      </header>

      <ReviewPreview reviewId={item.id} documentId={item.paperless_document_id} t={t} />

      <div className="review-content">
        {displaced && (
          <div className="review-conflict">
            <AlertTriangle size={18} />
            <div>
              <p role="status">{t(displaced === 'missing' ? 'review.draft_missing' : 'review.draft_moved')}</p>
              <button disabled={saving || queueLocked} onClick={() => onLocate(item.id)}>
                {t('review.find_draft')}
              </button>
            </div>
          </div>
        )}
        {conflictFields.length > 0 && (
          <div className="review-conflict" role="alert">
            <AlertTriangle size={18} />
            <div>
              <span>{t('review.conflict', { fields: conflictFields.join(', ') })}</span>
              <button disabled={busy} onClick={() => void run(setBusy, setError, async () => {
                setResolution(null);
                setResolution(await api.reviewConflictContext(item.id));
              }, t)}>{t('generic.refresh')}</button>
              {resolution && Object.entries(resolution.current_fields).map(([field, value]) => (
                <p key={field}>{stageLabel((field === 'created' ? 'document_date' : field === 'content' ? 'ocr' : field) as Stage, t) ?? field}: {t('review.current', { value: metadataValue(value) ?? t('generic.empty') })}</p>
              ))}
            </div>
          </div>
        )}

        {rows.length > 0 && (
          <div className="metadata-review">
            {rows.map((row) => (
              <div className={`metadata-review-row ${row.lowConfidence ? 'low-confidence' : ''}`} key={row.field}>
                <div>
                  <strong>{row.label}</strong>
                  {row.current !== undefined && <small>{t('review.current', { value: row.current })}</small>}
                </div>
                <div>
                  <span>{t('review.suggestion', { value: row.suggested ?? t('generic.empty') })}</span>
                  {row.confidence !== null && (
                    <small>{t('review.confidence', { value: confidenceLabel(row.confidence, formatPercent) })}</small>
                  )}
                  {row.evidence && <small>{t('review.evidence', { value: row.evidence })}</small>}
                </div>
                {row.editableKey && (row.editableKey === 'correspondent' || row.editableKey === 'document_type') && metadataOptions ? (
                  // #420: pick by name, send the Paperless id.
                  <div data-review-edit>
                    <SearchableSelect
                      disabled={busy}
                      label={t('review.edit_field', { field: row.label })}
                      options={metadataOptions[row.editableKey]}
                      value={parseReviewId(edit[row.editableKey])}
                      onChange={(id) => setEdit((current) => ({ ...current, [row.editableKey!]: id === null ? '' : String(id) }))}
                      noneLabel={t('review.select.none')}
                      noMatchesLabel={t('review.select.no_matches')}
                      moreLabel={(count) => t('review.select.more', { count })}
                      placeholder={t('review.select.placeholder')}
                    />
                  </div>
                ) : row.editableKey ? (
                  <label data-review-edit>
                    {t('review.edit')}
                    <input
                      disabled={busy && !displaced}
                      readOnly={Boolean(displaced)}
                      aria-label={t('review.edit_field', { field: row.label })}
                      type={row.editableKey === 'created' ? 'date' : 'text'}
                      value={edit[row.editableKey] ?? ''}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setEdit((current) => ({ ...current, [row.editableKey!]: value }));
                      }}
                      placeholder={row.placeholder}
                    />
                  </label>
                ) : null}
              </div>
            ))}
          </div>
        )}

        <ReviewDetails patch={patch} catalog={catalog} />

        {warnings.length > 0 && (
          <div className="review-warnings">
            {warnings.map((warning) => (
              <span key={warning}><AlertTriangle size={14} aria-hidden="true" /> {warning}</span>
            ))}
          </div>
        )}

        {item.debug_context && <DebugContextDetails context={item.debug_context} />}

        <details>
          <summary>{t('review.raw_patch')}</summary>
          <pre>{JSON.stringify(item.edited_patch ?? item.suggested_patch, null, 2)}</pre>
        </details>
        {hasEdits && (
          <div className="review-unsaved">
            {!displaced && <span role="status">{t('review.unsaved', { action: t('review.apply_edited') })}</span>}
            <button type="button" className="secondary-button" disabled={saving || queueLocked} onClick={() => {
              setEdit(original);
              document.getElementById(reviewAnchorId(item.id))?.querySelector<HTMLInputElement>('[data-review-edit] input')?.focus();
            }}>
              {t('review.reset_edits')}
            </button>
          </div>
        )}
      </div>

      <footer>
        <button className={hasEdits ? undefined : 'primary-button'} title={t('review.approve')} disabled={busy || hasEdits || (conflictFields.length > 0 && !resolution)} onClick={approve} data-review-action="approve" aria-keyshortcuts="a">
          <Check size={16} /> {t('review.approve')}
        </button>
        {patch && Object.keys(edit).length > 0 && (
          <button className={hasEdits ? 'primary-button' : undefined} title={t('review.apply_edited')} disabled={busy || (conflictFields.length > 0 && !resolution)} onClick={() => void applyEdited()}>
            <Save size={16} /> {t('review.apply_edited')}
          </button>
        )}
        <button
          title={t('review.auto_fix_one')}
          disabled={busy || hasEdits || item.edited_patch != null || item.conflicted_at != null ||
            patch?.archivist_new_objects != null || patch?.standard_metadata?.consensus_disagreed === true ||
            typeof patch?.correspondent === 'string' ||
            typeof patch?.document_type === 'string'}
          onClick={() => onAutoFix(item.id)}
        >
          <Wrench size={16} /> {t('review.auto_fix_one')}
        </button>
        {item.stage === 'metadata' && (
          <button title={t('review.retry.button')} disabled={busy || hasEdits || retryLocked} onClick={() => onRetry(item.id)}>
            <RefreshCw size={16} /> {t('review.retry.button')}
          </button>
        )}
        <button title={t('review.reject')} disabled={busy || hasEdits} onClick={reject} data-review-action="reject" aria-keyshortcuts="r">
          <X size={16} /> {t('review.reject')}
        </button>
      </footer>
    </article>
  );
}

const ReviewCardMemo = memo(
  ReviewCard,
  (prev, next) => {
    if (prev.t !== next.t) return false;
    if (prev.selected !== next.selected) return false;
    if (prev.focused !== next.focused) return false;
    if (prev.active !== next.active) return false;
    if (prev.queueLocked !== next.queueLocked || prev.retryLocked !== next.retryLocked) return false;
    if (prev.trackDraft !== next.trackDraft || prev.trackSaving !== next.trackSaving) return false;
    if (prev.metadataOptions !== next.metadataOptions) return false;
    if (prev.catalog !== next.catalog) return false;
    if (prev.displaced !== next.displaced || prev.onLocate !== next.onLocate) return false;
    if (prev.onActivate !== next.onActivate) return false;
    if (prev.onRetry !== next.onRetry) return false;
    if (prev.onSelect !== next.onSelect) return false;
    if (prev.onDecided !== next.onDecided) return false;
    if (prev.onAutoFix !== next.onAutoFix) return false;
    if (prev.setError !== next.setError) return false;
    const a = prev.item;
    const b = next.item;
    return (
      a.id === b.id &&
      a.status === b.status &&
      a.stage === b.stage &&
      a.created_at === b.created_at &&
      a.paperless_document_id === b.paperless_document_id &&
      a.paperless_title === b.paperless_title &&
      a.suggested_patch === b.suggested_patch &&
      a.edited_patch === b.edited_patch &&
      a.validation_warnings === b.validation_warnings &&
      a.conflict_fields === b.conflict_fields &&
      a.conflicted_at === b.conflicted_at &&
      a.debug_context === b.debug_context
    );
  }
);

function asReviewPatch(value: unknown): ReviewPatchRecord | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as ReviewPatchRecord;
  }
  return null;
}

export function reviewEditStateFromPatch(patch: ReviewPatchRecord | null): ReviewEditState {
  if (!patch) return {};
  const state: ReviewEditState = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'title')) state.title = String(patch.title ?? '');
  if (Object.prototype.hasOwnProperty.call(patch, 'correspondent')) state.correspondent = String(patch.correspondent ?? '');
  if (Object.prototype.hasOwnProperty.call(patch, 'document_type')) state.document_type = String(patch.document_type ?? '');
  if (Object.prototype.hasOwnProperty.call(patch, 'created')) state.created = String(patch.created ?? '');
  return state;
}

export function buildEditedReviewPatch(patch: ReviewPatchRecord, edit: ReviewEditState): Record<string, unknown> | null {
  const edited: Record<string, unknown> = { ...patch };
  delete edited.standard_metadata;
  if (edit.title !== undefined) edited.title = edit.title.trim();
  if (edit.created !== undefined) edited.created = edit.created.trim();
  for (const key of ['correspondent', 'document_type'] as const) {
    if (edit[key] === undefined) continue;
    const trimmed = edit[key]!.trim();
    if (trimmed === '') {
      // The empty string is an unresolved proposal, never an implicit clear.
      if (patch[key] === '') return null;
      edited[key] = null;
      continue;
    }
    const numeric = Number(trimmed);
    if (!Number.isInteger(numeric) || numeric <= 0) return null;
    edited[key] = numeric;
  }
  return edited;
}

/** Edit-state id string -> numeric Paperless id, or null for empty/invalid. */
function parseReviewId(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const numeric = Number(value.trim());
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function standardMetadataRows(
  stage: string,
  patch: ReviewPatchRecord | null,
  metadata: ReviewPatchRecord | null,
  t: TFunction,
  options: ReviewMetadataOptions | null
) {
  if (!patch) return [];
  const rows: Array<{
    field: string;
    label: string;
    current?: string;
    suggested?: string;
    confidence: number | null;
    evidence?: string;
    lowConfidence: boolean;
    editableKey?: keyof ReviewEditState;
    placeholder?: string;
  }> = [];
  const confidence = numericMetadata(metadata?.confidence);
  function label(value: unknown, key?: keyof ReviewMetadataOptions) {
    if (key && typeof value === 'number') {
      return options?.[key].find((entry) => entry.id === value)?.name ?? `#${value}`;
    }
    // Absence means the worker didn't include a comparison value. Only an
    // explicit null/empty string is evidence that the field is empty.
    return value === undefined ? undefined : metadataValue(value) ?? t('generic.empty');
  }
  // Composite metadata patches have no single-field discriminator.
  const metadataField = stage === 'metadata' ? metadataValue(metadata?.field) : undefined;
  const matches = (field: string) => stage === 'metadata' && (!metadataField || metadataField === field);
  const isMetaCorrespondent = matches('correspondent');
  const isMetaDocumentType = matches('document_type');
  const isMetaDocumentDate = matches('document_date');
  if ((stage === 'title' || matches('title')) && Object.prototype.hasOwnProperty.call(patch, 'title')) {
    rows.push({
      field: 'title',
      label: t('stage.title'),
      current: label(metadata?.current_title),
      suggested: metadataValue(patch.title),
      confidence,
      evidence: metadataValue(metadata?.evidence),
      lowConfidence: confidence !== null && confidence < 0.7,
      editableKey: 'title'
    });
  }
  if ((stage === 'correspondent' || isMetaCorrespondent) && Object.prototype.hasOwnProperty.call(patch, 'correspondent')) {
    rows.push({
      field: 'correspondent',
      label: t('stage.correspondent'),
      current: label(metadata?.current_correspondent, 'correspondent'),
      suggested: metadataValue(metadata?.suggested_name) ?? label(patch.correspondent, 'correspondent'),
      confidence,
      evidence: metadataValue(metadata?.evidence),
      lowConfidence: confidence !== null && confidence < 0.7,
      editableKey: 'correspondent',
      placeholder: t('review.placeholder.correspondent')
    });
  }
  if ((stage === 'document_type' || isMetaDocumentType) && Object.prototype.hasOwnProperty.call(patch, 'document_type')) {
    rows.push({
      field: 'document_type',
      label: t('stage.document_type'),
      current: label(metadata?.current_document_type, 'document_type'),
      suggested: metadataValue(metadata?.suggested_name) ?? label(patch.document_type, 'document_type'),
      confidence,
      evidence: metadataValue(metadata?.evidence),
      lowConfidence: confidence !== null && confidence < 0.7,
      editableKey: 'document_type',
      placeholder: t('review.placeholder.document_type')
    });
  }
  if ((stage === 'document_date' || isMetaDocumentDate) && Object.prototype.hasOwnProperty.call(patch, 'created')) {
    rows.push({
      field: 'document_date',
      label: t('stage.document_date'),
      current: label(metadata?.current_date),
      suggested: metadataValue(metadata?.suggested_date) ?? metadataValue(patch.created),
      confidence,
      evidence: metadataValue(metadata?.evidence),
      lowConfidence: confidence !== null && confidence < 0.7,
      editableKey: 'created',
      placeholder: t('review.placeholder.document_date')
    });
  }
  return rows;
}

function numericMetadata(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function metadataValue(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}
