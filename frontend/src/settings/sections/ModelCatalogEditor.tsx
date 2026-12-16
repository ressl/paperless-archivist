import { useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { ChevronLeft, ChevronRight, Plus, X } from 'lucide-react';
import { AiProviderKind, ModelCatalogEntry, ModelUsageTier } from '../../api/client';
import { type TFunction, useI18n } from '../../i18n/I18nProvider';
import { usageTierLabel } from './helpers';

const CATALOG_PROVIDER_KINDS: AiProviderKind[] = ['ollama', 'openai', 'anthropic', 'openai_compatible', 'mineru'];
const CATALOG_USAGE_TIERS: ModelUsageTier[] = ['low', 'medium', 'high', 'extra_high'];
const PAGE_SIZE = 20;

function matchCatalog(entries: ModelCatalogEntry[], query: string, t: TFunction) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  if (!terms[0]) return null;
  return entries.flatMap((entry, index) => {
    const text = [
      entry.provider_kind, t(`settings.provider.kind.${entry.provider_kind}`),
      entry.capability, t(`settings.catalog.${entry.capability}`), entry.model_id,
      entry.label, entry.context, entry.best_for
    ]
      .join(' ').toLowerCase();
    return terms.every((term) => text.includes(term)) ? [index] : [];
  });
}

export type CatalogHandle = { reveal: (index: number) => void };

export function ModelCatalogEditor({
  ref,
  catalog,
  errors,
  onChange
}: {
  ref?: Ref<CatalogHandle>;
  catalog: ModelCatalogEntry[];
  errors?: ReadonlyMap<number, string>;
  onChange: (next: ModelCatalogEntry[]) => void;
}) {
  const { t, formatNumber } = useI18n();
  const prefix = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // Keep matches stable while editing an ID that was itself a search hit.
  const [matches, setMatches] = useState<number[] | null>(null);
  const [page, setPage] = useState(0);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const table = useRef<HTMLTableElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const entries = catalog ?? [];
  const count = matches?.length ?? entries.length;
  const lastPage = Math.max(0, Math.ceil(count / PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const first = current * PAGE_SIZE;
  const last = Math.min(first + PAGE_SIZE, count);
  const rows = Array.from({ length: last - first }, (_, i) => matches?.[first + i] ?? first + i);
  const reveal = (index: number) => {
    // Native toggle events can arrive after a quick close and reveal. Open
    // the disclosure before moving focus, including within the same task.
    if (disclosure.current) disclosure.current.open = true;
    setOpen(true);
    setQuery('');
    setMatches(null);
    setPage(Math.floor(index / PAGE_SIZE));
    setFocusRow(index % PAGE_SIZE);
  };
  useImperativeHandle(ref, () => ({ reveal }));
  useLayoutEffect(() => {
    if (!open || focusRow === null) return;
    const target = table.current?.tBodies[0]?.rows[focusRow]?.querySelector<HTMLInputElement>('input[type="text"]')
      ?? search.current;
    target?.focus();
    target?.scrollIntoView?.({ block: 'center' });
    setFocusRow(null);
  }, [focusRow, open]);
  const filter = (value: string) => {
    setQuery(value);
    setMatches(matchCatalog(entries, value, t));
    setPage(0);
  };
  const updateAt = (index: number, patch: Partial<ModelCatalogEntry>) =>
    onChange(entries.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)));
  const removeAt = (index: number) => {
    const next = entries.filter((_, idx) => idx !== index);
    const remaining = matchCatalog(next, query, t);
    const total = remaining?.length ?? next.length;
    const position = Math.min(first + rows.indexOf(index), total - 1);
    setMatches(remaining);
    setPage(Math.max(0, Math.floor(position / PAGE_SIZE)));
    setFocusRow(position % PAGE_SIZE);
    onChange(next);
  };
  const add = () => {
    reveal(entries.length);
    onChange([...entries, { provider_kind: 'ollama', capability: 'text', model_id: '', recommended: false }]);
  };
  return (
    <details ref={disclosure} className="provider-tuning model-catalog" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('settings.catalog.title')} ({formatNumber(entries.length)})</summary>
      {open && <div className="provider-tuning-body">
        <p className="field-hint">{t('settings.catalog.hint')}</p>
        <div className="catalog-toolbar">
          <input
            ref={search}
            type="search"
            aria-label={t('settings.catalog.search')}
            placeholder={t('settings.catalog.search')}
            value={query}
            onChange={(event) => filter(event.target.value)}
          />
          <button type="button" className="secondary-button" onClick={add}>
            <Plus size={16} aria-hidden="true" /> {t('settings.catalog.add')}
          </button>
          <div className="catalog-pager">
            <button type="button" className="icon-button" disabled={!current} aria-label={t('settings.catalog.previous')}
              onClick={() => setPage(current - 1)}>
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <span className="field-hint" role="status">
              {count ? t('settings.catalog.range', {
                first: formatNumber(first + 1), last: formatNumber(last), total: formatNumber(count)
              }) : t('settings.catalog.empty')}
            </span>
            <button type="button" className="icon-button" disabled={current === lastPage} aria-label={t('settings.catalog.next')}
              onClick={() => setPage(current + 1)}>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        {count > 0 && <div className="table-wrap data-table">
          <table ref={table} className="catalog-table" aria-label={t('settings.catalog.title')}>
            <thead>
              <tr>
                <th>{t('settings.catalog.col.provider')}</th>
                <th>{t('settings.catalog.col.capability')}</th>
                <th>{t('settings.catalog.col.model')}</th>
                <th>{t('settings.catalog.col.recommended')}</th>
                <th>{t('settings.catalog.col.usage')}</th>
                <th>{t('settings.catalog.col.context')}</th>
                <th>{t('settings.catalog.col.best_for')}</th>
                <th><span className="sr-only">{t('settings.catalog.col.actions')}</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((index) => {
                const entry = entries[index];
                const error = errors?.get(index);
                const errorId = `${prefix}-error-${index}`;
                const rowNumber = formatNumber(index + 1);
                return entry && (
                <tr key={index}>
                  <td data-label={`#${rowNumber} · ${t('settings.catalog.col.provider')}`}>
                    <div className="catalog-provider">
                      <span>#{rowNumber}</span>
                      <select
                        value={entry.provider_kind}
                        aria-label={t('settings.catalog.col.provider')}
                        onChange={(event) => updateAt(index, { provider_kind: event.target.value as AiProviderKind })}
                      >
                        {CATALOG_PROVIDER_KINDS.map((kind) => (
                          <option key={kind} value={kind}>
                            {t(`settings.provider.kind.${kind}`)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </td>
                  <td data-label={t('settings.catalog.col.capability')}>
                    <select
                      value={entry.capability}
                      aria-label={t('settings.catalog.col.capability')}
                      onChange={(event) => updateAt(index, { capability: event.target.value as 'text' | 'vision' })}
                    >
                      <option value="text">{t('settings.catalog.text')}</option>
                      <option value="vision">{t('settings.catalog.vision')}</option>
                    </select>
                  </td>
                  <td data-label={t('settings.catalog.col.model')}>
                    <input
                      type="text"
                      value={entry.model_id}
                      title={entry.model_id}
                      aria-label={t('settings.catalog.col.model')}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? errorId : undefined}
                      onChange={(event) => updateAt(index, { model_id: event.target.value })}
                      onBlur={() => {
                        const id = entry.model_id.trim();
                        if (id !== entry.model_id) updateAt(index, { model_id: id });
                      }}
                    />
                    {error && <span className="form-field-error" id={errorId}>{error}</span>}
                  </td>
                  <td data-label={t('settings.catalog.col.recommended')}>
                    <input
                      type="checkbox"
                      checked={entry.recommended}
                      aria-label={t('settings.catalog.col.recommended')}
                      onChange={(event) => updateAt(index, { recommended: event.target.checked })}
                    />
                  </td>
                  <td data-label={t('settings.catalog.col.usage')}>
                    <select
                      value={entry.usage_tier ?? ''}
                      aria-label={t('settings.catalog.col.usage')}
                      onChange={(event) =>
                        updateAt(index, {
                          usage_tier: event.target.value === '' ? undefined : (event.target.value as ModelUsageTier)
                        })
                      }
                    >
                      <option value="">—</option>
                      {CATALOG_USAGE_TIERS.map((tier) => (
                        <option key={tier} value={tier}>
                          {usageTierLabel(tier, t)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td data-label={t('settings.catalog.col.context')}>
                    <input
                      value={entry.context ?? ''}
                      title={entry.context || undefined}
                      aria-label={t('settings.catalog.col.context')}
                      onChange={(event) =>
                        updateAt(index, { context: event.target.value.trim() === '' ? undefined : event.target.value })
                      }
                    />
                  </td>
                  <td data-label={t('settings.catalog.col.best_for')}>
                    <input
                      value={entry.best_for ?? ''}
                      title={entry.best_for || undefined}
                      aria-label={t('settings.catalog.col.best_for')}
                      onChange={(event) =>
                        updateAt(index, { best_for: event.target.value.trim() === '' ? undefined : event.target.value })
                      }
                    />
                  </td>
                  <td data-label={t('settings.catalog.col.actions')}>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('settings.catalog.remove')}
                      title={t('settings.catalog.remove')}
                      onClick={() => removeAt(index)}
                    >
                      <X size={16} />
                    </button>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>}
      </div>}
    </details>
  );
}
