import { inventoryFilterSearchParams, type InventoryItem, type InventoryQueryParams } from '../api/client';
import { parseDocumentId } from '../lib/documentId';
import type { languageOptions } from '../data/worldLanguages';

export const PAGE_SIZE = 500;
export const MISSING_METADATA = ['queued', 'unknown'];
// Stage columns have their own status set (migration 0043). Running is a run status.
export const STATUS_OPTIONS = ['queued', 'succeeded', 'failed', 'waiting_review', 'rejected', 'unknown', 'not_needed', 'skipped'] as const;
export const RUN_STATUS_OPTIONS = ['queued', 'running', 'waiting_review', 'applying', 'succeeded', 'failed', 'rejected', 'cancelled'] as const;

export type Filters = {
  id?: number;
  q?: string;
  ocr_status: string[];
  metadata_status: string[];
  run_status: string[];
  tags_include: string[];
  tags_exclude: string[];
  language?: string;
  date_from?: string;
  date_to?: string;
  has_error?: boolean;
  needs_review?: boolean;
  /** Paperless correspondent ids and/or 'none' (#447). */
  correspondent: string[];
  /** Paperless document type ids and/or 'none' (#447). */
  document_type: string[];
};

export const EMPTY_FILTERS: Filters = {
  ocr_status: [],
  metadata_status: [],
  run_status: [],
  tags_include: [],
  tags_exclude: [],
  correspondent: [],
  document_type: [],
};

/** Parse filters from a query string (the URL, or a saved view's query, #447). */
export function parseFiltersFromSearch(search: string): Filters | null {
  const sp = new URLSearchParams(search);
  // Repeated filter keys cannot be represented in the saved-view contract.
  for (const key of [
    'id', 'q', 'ocr_status', 'metadata_status', 'run_status', 'tag', 'not_tag', 'lang',
    'date_from', 'date_to', 'has_error', 'needs_review', 'correspondent', 'document_type'
  ]) {
    if (sp.getAll(key).length > 1) return null;
  }
  const csv = (key: string) => {
    const value = sp.get(key);
    if (!value) return [];
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  };
  const idValue = sp.get('id');
  const id = idValue === null ? undefined : parseDocumentId(idValue);
  if (id === null) return null;
  const hasError = sp.get('has_error');
  const needsReview = sp.get('needs_review');
  if ([hasError, needsReview].some((value) => value !== null && value !== 'true' && value !== 'false')) {
    return null;
  }
  return {
    id,
    q: sp.get('q') ?? undefined,
    ocr_status: csv('ocr_status'),
    metadata_status: csv('metadata_status'),
    run_status: csv('run_status'),
    tags_include: csv('tag'),
    tags_exclude: csv('not_tag'),
    language: sp.get('lang') ?? undefined,
    date_from: sp.get('date_from') ?? undefined,
    date_to: sp.get('date_to') ?? undefined,
    has_error: hasError === 'true' ? true : hasError === 'false' ? false : undefined,
    needs_review: needsReview === 'true' ? true : needsReview === 'false' ? false : undefined,
    correspondent: csv('correspondent'),
    document_type: csv('document_type'),
  };
}

export function filtersToUrl(filters: Filters): string {
  const qs = inventoryFilterSearchParams(filtersToParams(filters)).toString();
  return qs ? `?${qs}` : '';
}

export function filtersToParams(filters: Filters): InventoryQueryParams {
  return {
    id: filters.id,
    q: filters.q,
    ocr_status: filters.ocr_status.length ? filters.ocr_status : undefined,
    metadata_status: filters.metadata_status.length ? filters.metadata_status : undefined,
    run_status: filters.run_status.length ? filters.run_status : undefined,
    tag: filters.tags_include.length ? filters.tags_include : undefined,
    not_tag: filters.tags_exclude.length ? filters.tags_exclude : undefined,
    lang: filters.language,
    date_from: filters.date_from,
    date_to: filters.date_to,
    has_error: filters.has_error,
    needs_review: filters.needs_review,
    correspondent: filters.correspondent.length ? filters.correspondent : undefined,
    document_type: filters.document_type.length ? filters.document_type : undefined,
  };
}

export function isFiltersEmpty(f: Filters): boolean {
  return (
    f.id == null &&
    !f.q &&
    !f.ocr_status.length &&
    !f.metadata_status.length &&
    !f.run_status.length &&
    !f.tags_include.length &&
    !f.tags_exclude.length &&
    !f.language &&
    !f.date_from &&
    !f.date_to &&
    f.has_error == null &&
    f.needs_review == null &&
    !f.correspondent.length &&
    !f.document_type.length
  );
}

export function formatLanguageDetection(item: InventoryItem, languages: ReturnType<typeof languageOptions>) {
  const tag = item.detected_language;
  if (!tag) return '-';
  const option = languages.find((language) => language.tag === tag);
  const label = option ? option.uiName : tag;
  const confidence = item.detected_language_confidence;
  if (confidence == null) return label;
  return `${label} ${Math.round(confidence * 100)}%`;
}
