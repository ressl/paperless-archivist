import { ChevronDown, Plus, Trash2, TriangleAlert, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { api, type RuntimeSettings } from '../../api/client';
import { useI18n } from '../../i18n/I18nProvider';
import { useConfirm } from '../../lib/ConfirmDialog';
import { useFieldDraft } from '../../lib/fieldDrafts';
import { SearchableSelect } from '../../lib/SearchableSelect';
import { FormField, NumberField, Section } from '../../lib/ui';
import { useResource } from '../../lib/useResource';
import { validateFieldMappings } from './helpers';

type Mappings = RuntimeSettings['fields']['mappings'];

export function useFieldMappingEditor(mappings: Mappings = []) {
  const { t } = useI18n();
  const [raw, setRaw] = useState('');
  const [active, setActive] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const validation = validateFieldMappings(mappings, raw, t);
  const firstError = validation.errors.findIndex(Boolean);
  const invalid = firstError !== -1 || Boolean(validation.importError);
  function reveal(index: number | null) {
    setActive(index);
    requestAnimationFrame(() => {
      const field = root.current?.querySelector<HTMLElement>(index === null ? '.mapping-import' : '.mapping-name');
      field?.focus();
      field?.closest('.form-field')?.scrollIntoView?.({ block: 'center' });
    });
  }
  return {
    ...validation, raw, setRaw, active, setActive, invalid, root, reveal,
    focusError: () => reveal(firstError === -1 ? null : firstError)
  };
}

export function FieldsSection({
  value,
  editor,
  onChange
}: {
  value: RuntimeSettings['fields'];
  editor: ReturnType<typeof useFieldMappingEditor>;
  onChange: (patch: Partial<RuntimeSettings['fields']>) => void;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const { mappings } = value;
  const fields = useResource((signal) => api.paperlessCustomFields({ signal }), []);
  const catalog = fields.data;
  const available = new Map<string, string>();
  for (const option of catalog?.items ?? []) {
    available.set(option.name.toLowerCase(), option.name);
  }
  const used = new Set([...mappings, ...editor.additions].map((mapping) => mapping.field_name.toLowerCase()));
  const suggestions = catalog?.items.filter((field) => !used.has(field.name.toLowerCase())) ?? [];
  const addButton = useRef<HTMLButtonElement>(null);
  const ids = {
    maxFields: useId(),
    confidence: useId(),
    mappings: useId(),
    name: useId(),
    instructions: useId()
  };
  function importMappings() {
    if (editor.invalid || !editor.additions.length) return;
    onChange({ mappings: [...mappings, ...editor.additions] });
    editor.setRaw('');
  }
  useFieldDraft(Boolean(editor.raw.trim()), importMappings);
  const patch = (index: number, changes: Partial<Mappings[number]>) =>
    onChange({ mappings: mappings.map((row, i) => i === index ? { ...row, ...changes } : row) });
  function addMapping(name: string) {
    const active = editor.active;
    if (name && active !== null && mappings[active]?.field_name.trim() === '') {
      patch(active, { field_name: name });
      editor.reveal(active);
      return;
    }
    onChange({ mappings: [...mappings, { field_name: name, enabled: true, aliases: [], instructions: null }] });
    editor.reveal(mappings.length);
  }
  const remove = async (index: number) => {
    const row = mappings[index];
    if ((row.field_name || row.instructions || row.aliases.length) && !await confirm({
      title: t('settings.mappings.remove'),
      description: t('settings.mappings.remove_hint', { name: row.field_name || t('settings.mappings.name') }),
      confirmLabel: t('settings.mappings.remove')
    })) return;
    onChange({ mappings: mappings.filter((_, i) => i !== index) });
    editor.setActive(null);
    requestAnimationFrame(() => addButton.current?.focus());
  };
  return (
    <Section title={t('settings.workflow.section.fields')}>
      <FormField label={t('settings.workflow.max_fields')} htmlFor={ids.maxFields}>
        <NumberField
          id={ids.maxFields}
          min={1}
          max={50}
          value={value.max_fields}
          onCommit={(max_fields) => onChange({ max_fields })}
        />
      </FormField>
      <FormField label={t('settings.workflow.field_confidence')} htmlFor={ids.confidence}>
        <NumberField
          id={ids.confidence}
          min={0}
          max={1}
          step={0.05}
          integer={false}
          value={value.confidence_threshold}
          onCommit={(confidence_threshold) => onChange({ confidence_threshold })}
        />
      </FormField>
      <div className="field-mappings" ref={editor.root}>
        <p className="field-hint">{t('settings.mappings.description')}</p>
        {mappings.map((row, index) => {
          const open = editor.active === index;
          const name = row.field_name.trim() || t('settings.mappings.name');
          const missing = !editor.errors[index] && !catalog?.truncated && available.size > 0 &&
            !available.has(row.field_name.toLowerCase());
          const match = missing && available.get(name.toLowerCase());
          const hint = missing ? `${ids.name}-hint-${index}` : undefined;
          const notice = missing && (
            <div className="mapping-missing">
              <TriangleAlert size={15} aria-hidden="true" />
              <span id={hint}>{t('settings.mappings.unmatched')}</span>
              {match && !used.has(match.toLowerCase()) && (
                <button className="link-button" type="button" onClick={() => {
                  patch(index, { field_name: match });
                  editor.reveal(index);
                }}>
                  {t('settings.mappings.use_name', { name: match })}
                </button>
              )}
            </div>
          );
          return (
            <div key={index} className="field-mapping">
              <button
                className="mapping-toggle"
                type="button"
                aria-expanded={open}
                aria-describedby={hint}
                onClick={() => editor.setActive(open ? null : index)}
              >
                <span>{name}</span>
                <small>{row.enabled ? t('settings.mappings.active') : t('settings.mappings.inactive')}</small>
                <ChevronDown size={15} aria-hidden="true" />
              </button>
              {!open && notice}
              {open && (
                <div className="mapping-fields">
                  <FormField label={t('settings.mappings.name')} htmlFor={ids.name} error={editor.errors[index]}>
                    <input className="mapping-name" id={ids.name} value={row.field_name} aria-describedby={hint}
                      onChange={(event) => patch(index, { field_name: event.target.value })} />
                  </FormField>
                  {notice}
                  <label className="inline">
                    <input type="checkbox" checked={row.enabled}
                      onChange={(event) => patch(index, { enabled: event.target.checked })} />
                    {t('settings.mappings.enabled')}
                  </label>
                  <AliasList aliases={row.aliases} onChange={(aliases) => patch(index, { aliases })} />
                  <FormField label={t('settings.mappings.instructions')} htmlFor={ids.instructions}>
                    <textarea id={ids.instructions} rows={3} value={row.instructions ?? ''}
                      onChange={(event) => patch(index, { instructions: event.target.value || null })} />
                  </FormField>
                  <button type="button" className="secondary-button" onClick={() => void remove(index)}>
                    <Trash2 size={15} aria-hidden="true" /> {t('settings.mappings.remove')}
                  </button>
                </div>
              )}
              {!open && editor.errors[index] && <p className="form-field-error">{editor.errors[index]}</p>}
            </div>
          );
        })}
        {fields.error != null ? (
          <div className="mapping-catalog-status">
            <span className="field-hint">{t('settings.mappings.unavailable')}</span>
            <button type="button" className="secondary-button" onClick={() => void fields.reload()}>
              {t('generic.retry')}
            </button>
          </div>
        ) : fields.loading ? (
          <p role="status" className="field-hint">{t('generic.loading')}</p>
        ) : catalog && (
          <>
            {suggestions.length > 0 && (
              <SearchableSelect
                label={t('settings.mappings.choose')}
                options={suggestions}
                value={null}
                onChange={(id) => {
                  const option = suggestions.find((field) => field.id === id);
                  if (option) addMapping(option.name);
                }}
                placeholder={t('review.select.placeholder')}
                noMatchesLabel={t('review.select.no_matches')}
                moreLabel={(count) => t('review.select.more', { count })}
              />
            )}
            {catalog.truncated ? (
              <p className="field-hint">{t('settings.mappings.partial')}</p>
            ) : !catalog.items.length ? (
              <p className="field-hint">{t('settings.mappings.empty')}</p>
            ) : !suggestions.length && (
              <p className="field-hint">{t('settings.mappings.all_added')}</p>
            )}
          </>
        )}
        <button ref={addButton} type="button" className="secondary-button" onClick={() => addMapping('')}>
          <Plus size={15} aria-hidden="true" /> {t('settings.mappings.add')}
        </button>
        <FormField
          label={t('settings.workflow.field_mappings')}
          help={t('settings.workflow.field_mappings_hint')}
          error={editor.importError}
          htmlFor={ids.mappings}
        >
          <textarea
            id={ids.mappings}
            rows={3}
            className="mapping-import"
            value={editor.raw}
            onChange={(event) => editor.setRaw(event.target.value)}
            placeholder={t('settings.workflow.field_mappings_placeholder')}
          />
        </FormField>
        {editor.additions.length > 0 && (
          <button type="button" className="secondary-button" onClick={importMappings} disabled={editor.invalid}>
            {t('settings.mappings.import', { count: editor.additions.length })}
          </button>
        )}
      </div>
      {dialog}
    </Section>
  );
}

function AliasList({ aliases, onChange }: { aliases: string[]; onChange: (aliases: string[]) => void }) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const focus = (index: number) => requestAnimationFrame(() =>
    (list.current?.querySelectorAll('textarea')[index] ?? addButton.current)?.focus()
  );
  return (
    <div className="mapping-aliases" ref={list}>
      {aliases.map((alias, index) => (
        <div key={index} className="mapping-alias">
          <FormField label={t('settings.mappings.alias', { index: index + 1 })}>
            <textarea rows={1} value={alias} onChange={(event) =>
              onChange(aliases.map((current, i) => i === index ? event.target.value : current))} />
          </FormField>
          <button className="icon-button" type="button"
            aria-label={t('settings.mappings.remove_alias', { index: index + 1 })}
            onClick={() => {
              onChange(aliases.filter((_, i) => i !== index));
              focus(index);
            }}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      ))}
      <button ref={addButton} className="secondary-button" type="button" onClick={() => {
        onChange([...aliases, '']);
        focus(aliases.length);
      }}>
        <Plus size={15} aria-hidden="true" /> {t('settings.mappings.add_alias')}
      </button>
    </div>
  );
}
