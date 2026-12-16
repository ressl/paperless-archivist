import { Bookmark, Copy, Filter, RefreshCw, Search, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';
import { run } from '../lib/ui';
import { EMPTY_FILTERS, MISSING_METADATA, isFiltersEmpty, type Filters } from './types';

function ChipButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button className={`chip-button${active ? ' active' : ''}`} aria-pressed={active} onClick={onClick}>
      {label}
    </button>
  );
}

type InventoryFiltersBarProps = {
  filters: Filters;
  setFilters: React.Dispatch<React.SetStateAction<Filters>>;
  searchText: string;
  setSearchText: (value: string | null) => void;
  searchPending: boolean;
  invalidId: boolean;
  commitSearch: () => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
  setError: (error: string | null) => void;
  reload: () => Promise<unknown> | unknown;
  viewsOpen: boolean;
  setViewsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  advancedOpen: boolean;
  setAdvancedOpen: React.Dispatch<React.SetStateAction<boolean>>;
  duplicatesOpen: boolean;
  setDuplicatesOpen: React.Dispatch<React.SetStateAction<boolean>>;
};

export function InventoryFiltersBar({
  filters,
  setFilters,
  searchText,
  setSearchText,
  searchPending,
  invalidId,
  commitSearch,
  busy,
  setBusy,
  setError,
  reload,
  viewsOpen,
  setViewsOpen,
  advancedOpen,
  setAdvancedOpen,
  duplicatesOpen,
  setDuplicatesOpen,
}: InventoryFiltersBarProps) {
  const { t } = useI18n();

  // Each shortcut owns only its own values, even when combined with advanced filters.
  const toggleStatus = (key: 'ocr_status' | 'metadata_status' | 'run_status', values: string[]) => {
    setFilters((current) => {
      const active = values.every((value) => current[key].includes(value));
      const next = active
        ? current[key].filter((value) => !values.includes(value))
        : Array.from(new Set([...current[key], ...values]));
      return { ...current, [key]: next };
    });
  };

  const clearAll = () => {
    setSearchText(null);
    setFilters(EMPTY_FILTERS);
  };

  const filtersActive = !isFiltersEmpty(filters);
  const chipFailedOcrActive = filters.ocr_status.includes('failed');
  const chipWaitingReviewActive = filters.run_status.includes('waiting_review');
  const chipHasErrorActive = filters.has_error === true;
  const chipMissingMetadataActive = MISSING_METADATA.every((value) => filters.metadata_status.includes(value));

  return (
    <>
      <div className="inventory-search" role="search">
        <div className="toolbar inventory-search-bar">
          <div className="inventory-search-input">
            <Search size={16} aria-hidden="true" />
            <input
              type="text"
              placeholder={t('inventory.search_placeholder')}
              aria-label={t('inventory.search_placeholder')}
              aria-describedby={searchPending ? 'inventory-search-feedback' : undefined}
              aria-invalid={invalidId || undefined}
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter') commitSearch();
                if (event.key === 'Escape') setSearchText(null);
              }}
            />
            <button className="primary-button" disabled={invalidId} onClick={commitSearch}>
              {t('inventory.search_apply')}
            </button>
          </div>
          <button
            className="inventory-reload"
            aria-label={t('generic.reload')}
            title={t('generic.reload')}
            disabled={busy || searchPending}
            onClick={() => void run(setBusy, setError, reload, t)}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>
        {searchPending && (
          <div className="inventory-search-feedback">
            <small id="inventory-search-feedback" role="status">
              {t(invalidId ? 'inventory.invalid_id' : 'inventory.search_pending')}
            </small>
            <button className="chip-button" onClick={() => setSearchText(null)}>
              {t('generic.cancel')}
            </button>
          </div>
        )}
      </div>

      <div className="toolbar inventory-chips">
        <ChipButton
          label={t('inventory.chip.failed_ocr')}
          active={chipFailedOcrActive}
          onClick={() => toggleStatus('ocr_status', ['failed'])}
        />
        <ChipButton
          label={t('inventory.chip.waiting_review')}
          active={chipWaitingReviewActive}
          onClick={() => toggleStatus('run_status', ['waiting_review'])}
        />
        <ChipButton
          label={t('inventory.chip.has_error')}
          active={chipHasErrorActive}
          onClick={() => setFilters((current) => ({ ...current, has_error: current.has_error ? undefined : true }))}
        />
        <ChipButton
          label={t('inventory.chip.missing_metadata')}
          active={chipMissingMetadataActive}
          onClick={() => toggleStatus('metadata_status', MISSING_METADATA)}
        />
        <button
          className={`chip-button${advancedOpen ? ' active' : ''}`}
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <Filter size={14} /> {t('inventory.advanced_toggle')}
        </button>
        <button
          className={`chip-button${duplicatesOpen ? ' active' : ''}`}
          aria-expanded={duplicatesOpen}
          onClick={() => setDuplicatesOpen((open) => !open)}
        >
          <Copy size={14} /> {t('inventory.duplicates_toggle')}
        </button>
        <button
          className="chip-button inventory-toggle-views"
          aria-expanded={viewsOpen}
          aria-controls="inventory-views"
          onClick={() => setViewsOpen((open) => !open)}
        >
          <Bookmark size={14} /> {t('inventory.views.toggle')}
        </button>
        {filtersActive && (
          <button className="chip-button" onClick={clearAll}>
            <X size={14} /> {t('inventory.clear_filters')}
          </button>
        )}
      </div>
    </>
  );
}
