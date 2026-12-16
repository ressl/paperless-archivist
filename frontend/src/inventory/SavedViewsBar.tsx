import { useState, type FormEvent } from 'react';
import { Bookmark, Download, RefreshCw, Save, Trash2, Undo2, X } from 'lucide-react';
import { api, isApiError, type InventorySavedView } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { useConfirm } from '../lib/ConfirmDialog';
import { localizedErrorMessage } from '../lib/ui';
import { useResource } from '../lib/useResource';
import { filtersToParams, filtersToUrl, parseFiltersFromSearch, type Filters } from './types';

type SavedViewsBarProps = {
  filters: Filters;
  searchPending: boolean;
  /** Replace the active filters with a saved view's filters. */
  applyFilters: (filters: Filters) => void;
  setError: (error: string | null) => void;
};

/**
 * Saved inventory views and the filtered export (#447).
 *
 * Views are stored server-side per user (`/api/inventory/views`), so they
 * survive reloads and follow the user across browsers; the active filters
 * themselves also live in the URL. A failed list refresh must leave confirmed
 * writes visible and must not interfere with the independent export.
 */
export function SavedViewsBar({ filters, searchPending, applyFilters, setError }: SavedViewsBarProps) {
  const { t } = useI18n();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const views = useResource((signal) => api.inventoryViews({ signal }), []);
  const [selectedId, setSelectedId] = useState('');
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const items: InventorySavedView[] = views.data?.items ?? [];
  const selected = items.find((view) => view.id === selectedId) ?? null;
  const currentQuery = filtersToUrl(filters);
  const params = filtersToParams(filters);
  const stored = selected && parseFiltersFromSearch(selected.query);
  const modified = selected && stored && filtersToUrl(stored) !== currentQuery;

  const remember = (view: InventorySavedView) => {
    views.setData((current) => ({
      items: [...(current?.items ?? []).filter((item) => item.id !== view.id), view]
    }));
  };

  const selectView = (id: string) => {
    setSelectedId(id);
    setNotice(null);
    const view = items.find((item) => item.id === id);
    if (!view) return;
    const next = parseFiltersFromSearch(view.query);
    if (next) applyFilters(next);
    else setError(t('inventory.invalid_filters'));
  };

  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(localizedErrorMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  const saveNew = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (searchPending || busy || !trimmed) return;
    void perform(async () => {
      const view = await api.createInventoryView(trimmed, currentQuery);
      remember(view);
      setSelectedId(view.id);
      setNaming(false);
      setName('');
      setNotice(t('inventory.views.saved', { name: view.name }));
      await views.reload();
    });
  };

  const updateSelected = () => {
    if (searchPending || !selected || !modified) return;
    void perform(async () => {
      const view = await api.updateInventoryView(selected.id, selected.name, currentQuery);
      remember(view);
      setNotice(t('inventory.views.updated', { name: view.name }));
      await views.reload();
    });
  };

  const deleteSelected = async () => {
    if (!selected) return;
    const confirmed = await confirm({
      title: t('inventory.views.delete_confirm.title', { name: selected.name }),
      description: t('inventory.views.delete_confirm.description'),
      confirmLabel: t('inventory.views.delete')
    });
    if (!confirmed) return;
    await perform(async () => {
      try {
        await api.deleteInventoryView(selected.id);
      } catch (err) {
        // Already gone (e.g. deleted in another tab): just refresh the list.
        if (!(isApiError(err) && err.status === 404)) throw err;
      }
      setSelectedId('');
      views.setData((current) => ({
        items: (current?.items ?? []).filter((item) => item.id !== selected.id)
      }));
      await views.reload();
    });
  };

  const viewsAvailable = views.data != null;
  // API-token sessions have no personal views.
  const canRetry = views.error != null &&
    !(isApiError(views.error) && [401, 403].includes(views.error.status));

  return (
    <div className="toolbar inventory-views-bar" id="inventory-views">
      {viewsAvailable && (
        <>
          <label className="inventory-views-select">
            <Bookmark size={16} aria-hidden="true" />
            <select
              aria-label={t('inventory.views.label')}
              value={selected?.id ?? ''}
              title={selected?.name ?? t('inventory.views.label')}
              disabled={busy || views.loading}
              onChange={(event) => selectView(event.target.value)}
            >
              <option value="">{t('inventory.views.placeholder')}</option>
              {items.map((view) => (
                <option key={view.id} value={view.id}>{view.name}</option>
              ))}
            </select>
          </label>
          {!naming && (
            <button type="button" className="chip-button" disabled={busy || searchPending} onClick={() => setNaming(true)}>
              <Save size={14} aria-hidden="true" /> {t('inventory.views.save')}
            </button>
          )}
          {selected && (
            <>
              {modified && (
                <button type="button" className="chip-button" disabled={busy} onClick={() => selectView(selected.id)}>
                  <Undo2 size={14} aria-hidden="true" /> {t('inventory.views.restore')}
                </button>
              )}
              <button type="button" className="chip-button" disabled={busy || searchPending || !modified} onClick={updateSelected}>
                {t('inventory.views.update')}
              </button>
              <button type="button" className="chip-button" disabled={busy} onClick={() => void deleteSelected()}>
                <Trash2 size={14} aria-hidden="true" /> {t('inventory.views.delete')}
              </button>
            </>
          )}
        </>
      )}
      {canRetry && (
        <button type="button" className="chip-button" disabled={busy} onClick={() => void views.reload()}>
          <RefreshCw size={14} aria-hidden="true" /> {t('inventory.views.retry')}
        </button>
      )}
      <div className="inventory-export-group">
        {(['csv', 'json'] as const).map((format) => {
          const label = t(`inventory.export_${format}`);
          const content = <><Download size={15} aria-hidden="true" /> {format.toUpperCase()}</>;
          return searchPending ? (
            <button key={format} type="button" className="button-link" disabled aria-label={label}>{content}</button>
          ) : (
            <a key={format} className="button-link" aria-label={label} title={label} href={api.inventoryExportUrl(params, format)}>
              {content}
            </a>
          );
        })}
      </div>
      {viewsAvailable && naming && (
        <form className="inventory-views-form" onSubmit={saveNew}>
          <input
            type="text"
            value={name}
            maxLength={80}
            autoFocus
            aria-label={t('inventory.views.name')}
            placeholder={t('inventory.views.name')}
            onChange={(event) => setName(event.target.value)}
          />
          <button type="submit" className="chip-button" disabled={busy || searchPending || !name.trim()}>
            <Save size={14} aria-hidden="true" /> {t('generic.save')}
          </button>
          <button type="button" className="chip-button" onClick={() => setNaming(false)}>
            <X size={14} aria-hidden="true" /> {t('generic.cancel')}
          </button>
        </form>
      )}
      <small className="field-hint inline-notice" role="status" aria-live="polite">{notice}</small>
      {confirmDialog}
    </div>
  );
}
