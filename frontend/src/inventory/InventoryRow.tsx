import { memo } from 'react';
import { FileText, Sparkles, Stethoscope, Tags } from 'lucide-react';
import { type InventoryItem } from '../api/client';
import type { languageOptions } from '../data/worldLanguages';
import { useI18n, type TFunction } from '../i18n/I18nProvider';
import { Status } from '../lib/ui';
import { DebugContextDetails } from '../lib/DebugContextDetails';
import { formatLanguageDetection } from './types';

export type InventoryRowProps = {
  item: InventoryItem;
  selected: boolean;
  /** A trigger request for this row is in flight (#426). */
  pending?: boolean;
  queueDisabled?: boolean;
  onToggleSelect: (documentId: number) => void;
  languages: ReturnType<typeof languageOptions>;
  t: TFunction;
  onTriggerOcr: (documentId: number) => void;
  onTriggerMetadata?: (documentId: number) => void;
  onTriggerPipeline?: (documentId: number) => void;
  onDiagnose: (documentId: number) => void;
};

function DocumentTags({ tags }: { tags: string[] }) {
  const { t } = useI18n();
  if (!tags.length) return null;
  const chip = (tag: string) => <span className="document-tag" key={tag}>{tag}</span>;
  return (
    <div className="document-tags" aria-label={t('inventory.tags')} role="group">
      {tags.slice(0, 2).map(chip)}
      {tags.length > 2 && (
        <details>
          <summary><span className="sr-only">{t('inventory.tags')} </span>+{tags.length - 2}</summary>
          <div>{tags.slice(2).map(chip)}</div>
        </details>
      )}
    </div>
  );
}

export const InventoryRow = memo(
  function InventoryRow({ item, selected, pending = false, queueDisabled, onToggleSelect, languages, t, onTriggerOcr, onTriggerMetadata, onTriggerPipeline, onDiagnose }: InventoryRowProps) {
    const { formatDocumentDate } = useI18n();
    const id = item.paperless_document_id;
    // Icon-only buttons get a document-specific accessible name (#426).
    const actionLabel = (action: string) => t('inventory.action_for', { action, id });
    return (
      // `content-visibility: auto` lets the browser skip layout/paint for rows
      // outside the viewport, keeping a long (load-more) list cheap to render.
      <tr className={selected ? 'is-selected' : undefined} style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 112px' }}>
        <td className="select-col">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onToggleSelect(item.paperless_document_id)}
            aria-label={t('inventory.select_row', { id: item.paperless_document_id })}
          />
        </td>
        <td className="document-col">
          <strong className="document-title">{item.title || item.original_file_name || t('inventory.untitled')}</strong>
          <div className="inventory-row-meta">
            <span>#{id}</span>
            {(item.correspondent_name || item.document_type_name) && (
              <span>{[item.correspondent_name, item.document_type_name].filter(Boolean).join(' · ')}</span>
            )}
          </div>
          {item.current_tags && <DocumentTags tags={item.current_tags} />}
          {item.debug_context && <DebugContextDetails context={item.debug_context} compact />}
        </td>
        <td className="date-col">
          {item.document_date ? (
            <time dateTime={item.document_date}>{formatDocumentDate(item.document_date)}</time>
          ) : '–'}
          <span>{formatLanguageDetection(item, languages)}</span>
        </td>
        <td className="status-col">
          <span className="column-label" aria-hidden="true">{t('inventory.ocr')}</span>
          <Status value={item.ocr_status} />
        </td>
        <td className="status-col">
          <span className="column-label" aria-hidden="true">{t('inventory.metadata')}</span>
          <Status value={item.metadata_status} />
        </td>
        <td className="status-col">
          <span className="column-label" aria-hidden="true">{t('inventory.run')}</span>
          {item.current_run_status ? <Status value={item.current_run_status} /> : '–'}
        </td>
        <td className="actions-col">
          <div className="row-actions">
            <button
              type="button"
              title={t('inventory.trigger_ocr')}
              aria-label={actionLabel(t('inventory.trigger_ocr'))}
              disabled={pending || queueDisabled}
              aria-busy={pending}
              onClick={() => onTriggerOcr(id)}
            >
              <FileText size={16} aria-hidden="true" />
              <span>{t('inventory.ocr')}</span>
            </button>
            {onTriggerMetadata && (
              <button
                type="button"
                title={t('inventory.trigger_metadata')}
                aria-label={actionLabel(t('inventory.trigger_metadata'))}
                disabled={pending || queueDisabled}
                aria-busy={pending}
                onClick={() => onTriggerMetadata(id)}
              >
                <Tags size={16} aria-hidden="true" />
                <span>{t('inventory.metadata')}</span>
              </button>
            )}
            {onTriggerPipeline && (
              <button
                type="button"
                title={t('inventory.trigger_pipeline')}
                aria-label={actionLabel(t('inventory.trigger_pipeline'))}
                disabled={pending || queueDisabled}
                aria-busy={pending}
                onClick={() => onTriggerPipeline(id)}
              >
                <Sparkles size={16} aria-hidden="true" />
                <span>{t('inventory.action.pipeline')}</span>
              </button>
            )}
            <button
              type="button"
              title={t('inventory.diagnose.button')}
              aria-label={actionLabel(t('inventory.diagnose.button'))}
              onClick={() => onDiagnose(id)}
            >
              <Stethoscope size={16} aria-hidden="true" />
              <span>{t('inventory.action.diagnose')}</span>
            </button>
          </div>
        </td>
      </tr>
    );
  },
  (prev, next) => {
    if (prev.t !== next.t) return false;
    if (prev.selected !== next.selected) return false;
    if (prev.pending !== next.pending) return false;
    if (prev.queueDisabled !== next.queueDisabled) return false;
    if (prev.onToggleSelect !== next.onToggleSelect) return false;
    if (prev.languages !== next.languages) return false;
    if (prev.onTriggerOcr !== next.onTriggerOcr) return false;
    if (prev.onTriggerMetadata !== next.onTriggerMetadata) return false;
    if (prev.onTriggerPipeline !== next.onTriggerPipeline) return false;
    if (prev.onDiagnose !== next.onDiagnose) return false;
    const a = prev.item;
    const b = next.item;
    return (
      a.paperless_document_id === b.paperless_document_id &&
      a.title === b.title &&
      a.original_file_name === b.original_file_name &&
      a.ocr_status === b.ocr_status &&
      a.metadata_status === b.metadata_status &&
      a.current_tags === b.current_tags &&
      a.document_date === b.document_date &&
      a.current_run_status === b.current_run_status &&
      a.detected_language === b.detected_language &&
      a.detected_language_confidence === b.detected_language_confidence &&
      a.correspondent_name === b.correspondent_name &&
      a.document_type_name === b.document_type_name &&
      a.debug_context === b.debug_context
    );
  }
);
