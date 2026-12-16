import { memo } from 'react';
import { X } from 'lucide-react';
import type { languageOptions } from '../data/worldLanguages';
import { useI18n } from '../i18n/I18nProvider';
import { statusLabel } from '../lib/format';
import type { InventoryFacets } from './AdvancedPanel';
import { MISSING_METADATA, type Filters } from './types';

type Props = {
  filters: Filters;
  setFilters: React.Dispatch<React.SetStateAction<Filters>>;
  languages: ReturnType<typeof languageOptions>;
  facets: InventoryFacets | null;
};

/** Show the constraints left implicit by the search box and shortcut buttons. */
export const AppliedFilters = memo(function AppliedFilters({ filters, setFilters, languages, facets }: Props) {
  const { t, formatDocumentDate } = useI18n();
  const active: Array<{ label: string; value: string; clear: Partial<Filters> }> = [];

  if (filters.id != null && filters.q) {
    active.push({ label: t('inventory.search_apply'), value: filters.q, clear: { q: undefined } });
  }
  const status = (key: 'ocr_status' | 'metadata_status' | 'run_status', shortcut: string[]) => {
    const values = filters[key];
    const visible = shortcut.every((value) => values.includes(value)) ? shortcut : [];
    const rest = values.filter((value) => !visible.includes(value));
    if (rest.length) {
      active.push({
        label: t(`inventory.filter.${key}`),
        value: rest.map((value) => statusLabel(value, t)).join(', '),
        clear: { [key]: visible }
      });
    }
  };
  status('ocr_status', ['failed']);
  status('metadata_status', MISSING_METADATA);
  status('run_status', ['waiting_review']);

  for (const key of ['has_error', 'needs_review'] as const) {
    if (filters[key] == null || (key === 'has_error' && filters.has_error)) continue;
    active.push({
      label: t(`inventory.filter.${key}`),
      value: t(filters[key] ? 'generic.yes' : 'generic.no'),
      clear: { [key]: undefined }
    });
  }
  for (const key of ['correspondent', 'document_type'] as const) {
    if (!filters[key].length) continue;
    const options = key === 'correspondent' ? facets?.correspondents : facets?.document_types;
    const names = filters[key].map((id) => {
      if (id.toLowerCase() === 'none') return t('inventory.filter.not_set');
      return options?.find((item) => item.id === Number(id))?.name ?? `#${id}`;
    });
    active.push({ label: t(`inventory.filter.${key}`), value: names.join(', '), clear: { [key]: [] } });
  }
  for (const key of ['date_from', 'date_to'] as const) {
    if (filters[key]) {
      active.push({ label: t(`inventory.filter.${key}`), value: formatDocumentDate(filters[key]), clear: { [key]: undefined } });
    }
  }
  if (filters.language) {
    const language = languages.find((opt) => opt.tag === filters.language);
    active.push({ label: t('inventory.filter.language'), value: language?.uiName ?? filters.language, clear: { language: undefined } });
  }
  if (filters.tags_include.length) {
    active.push({ label: t('inventory.tags'), value: filters.tags_include.join(', '), clear: { tags_include: [] } });
  }
  if (filters.tags_exclude.length) {
    active.push({ label: t('inventory.tags_excluded'), value: filters.tags_exclude.join(', '), clear: { tags_exclude: [] } });
  }

  if (!active.length) return null;
  return (
    <div className="inventory-applied" role="group" aria-label={t('inventory.active_filters')}>
      {active.map(({ label, value, clear }) => {
        const name = t('inventory.remove_filter', { label, value });
        return (
          <button type="button" key={label} title={name} aria-label={name}
            onClick={() => setFilters((current) => ({ ...current, ...clear }))}
          >
            <span>{label}</span> <strong>{value}</strong>
            <X size={13} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
});
