import { useEffect, useRef } from 'react';
import { type InventoryItem } from '../api/client';
import type { languageOptions } from '../data/worldLanguages';
import { useI18n } from '../i18n/I18nProvider';
import { InventoryRow } from './InventoryRow';
import { EmptyState, ErrorState, LoadingState } from '../lib/states';

const COLUMN_COUNT = 7;

type InventoryTableProps = {
  items: InventoryItem[];
  loading: boolean;
  loadError?: string | null;
  onRetry?: () => void;
  pendingRows?: ReadonlySet<number>;
  queueDisabled?: boolean;
  selected: Set<number>;
  allOnPageSelected: boolean;
  onToggleSelect: (documentId: number) => void;
  onToggleSelectAll: () => void;
  languages: ReturnType<typeof languageOptions>;
  onTriggerOcr: (documentId: number) => void;
  onTriggerMetadata?: (documentId: number) => void;
  onTriggerPipeline?: (documentId: number) => void;
  onDiagnose: (documentId: number) => void;
};

export function InventoryTable({
  items,
  loading,
  loadError = null,
  onRetry,
  pendingRows,
  queueDisabled,
  selected,
  allOnPageSelected,
  onToggleSelect,
  onToggleSelectAll,
  languages,
  onTriggerOcr,
  onTriggerMetadata,
  onTriggerPipeline,
  onDiagnose,
}: InventoryTableProps) {
  const { t } = useI18n();

  // A11y: reflect a partial page selection as the checkbox's indeterminate
  // state (cannot be expressed via the `checked` attribute).
  const selectAllRef = useRef<HTMLInputElement>(null);
  const someSelected = items.some((item) => selected.has(item.paperless_document_id));
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someSelected && !allOnPageSelected;
    }
  }, [someSelected, allOnPageSelected]);

  return (
    <div className="table-wrap inventory-table">
      <table aria-busy={loading} aria-label={t('inventory.title')}>
        <thead>
          <tr>
            <th scope="col" className="select-col">
              <label className="inventory-select-all">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  checked={allOnPageSelected}
                  disabled={items.length === 0}
                  onChange={onToggleSelectAll}
                  aria-label={t('inventory.select_all')}
                />
                <span>{t('inventory.select_all')}</span>
              </label>
            </th>
            <th scope="col" className="document-col">{t('inventory.document_title')}</th>
            <th scope="col" className="date-col">{t('inventory.date')} · {t('inventory.language')}</th>
            <th scope="col" className="status-col">{t('inventory.ocr')}</th>
            <th scope="col" className="status-col">{t('inventory.metadata')}</th>
            <th scope="col" className="status-col">{t('inventory.run')}</th>
            <th scope="col" className="actions-col">{t('inventory.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 ? (
            <tr>
              <td colSpan={COLUMN_COUNT} className="empty-row">
                {loading ? (
                  <LoadingState compact label={t('inventory.loading')} />
                ) : loadError ? (
                  <ErrorState compact title={t('inventory.load_error')} detail={loadError} onRetry={onRetry} />
                ) : (
                  <EmptyState compact message={t('inventory.no_results')} />
                )}
              </td>
            </tr>
          ) : (
            items.map((item) => (
              <InventoryRow
                key={item.paperless_document_id}
                item={item}
                selected={selected.has(item.paperless_document_id)}
                pending={pendingRows?.has(item.paperless_document_id) ?? false}
                queueDisabled={queueDisabled}
                onToggleSelect={onToggleSelect}
                languages={languages}
                t={t}
                onTriggerOcr={onTriggerOcr}
                onTriggerMetadata={onTriggerMetadata}
                onTriggerPipeline={onTriggerPipeline}
                onDiagnose={onDiagnose}
              />
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
