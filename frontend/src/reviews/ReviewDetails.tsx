import type { ReviewPage } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function nameOrId(id: unknown, names?: Record<string, string>): string {
  return typeof id === 'number' ? names?.[id] ?? `#${id}` : String(id);
}

function Tags({ names, empty }: { names: string[]; empty: string }) {
  if (!names.length) return <>{empty}</>;
  return (
    <ul className="review-tags">
      {names.map((tag, i) => <li key={i}>{tag}</li>)}
    </ul>
  );
}

/** Show the fields actually sent to Paperless, including catalog proposals.
 * The model's free-text suggested_names may include discarded candidates. */
export function ReviewDetails({ patch, catalog }: {
  patch: Record<string, unknown> | null;
  catalog?: ReviewPage['catalog'];
}) {
  const { t } = useI18n();
  if (!patch) return null;
  const empty = t('generic.empty');
  function fieldValue(value: unknown): string {
    if (value == null || value === '') return empty;
    if (typeof value === 'boolean') return t(value ? 'generic.yes' : 'generic.no');
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  const pending = record(patch.archivist_new_objects);
  const correspondent = typeof pending?.correspondent === 'string' && !('correspondent' in patch)
    ? pending.correspondent : null;
  const newTags = Array.isArray(pending?.tags)
    ? pending.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '') : [];
  const tags = Array.isArray(patch.tags)
    ? patch.tags.map((id) => nameOrId(id, catalog?.tags)) : null;
  const fields = Array.isArray(patch.custom_fields) ? patch.custom_fields.map(record) : null;
  const content = typeof patch.content === 'string' ? patch.content : null;
  if (!correspondent && !newTags.length && !tags && !fields && content === null) return null;
  return (
    <section className="review-details">
      <dl>
        {tags && (
          <div>
            <dt>{t('stage.tags')}</dt>
            <dd><Tags names={tags} empty={empty} /></dd>
          </div>
        )}
        {fields && (
          <div>
            <dt>{t('stage.fields')}</dt>
            <dd>
              {fields.length === 0 ? empty : (
                <dl className="review-fields">
                  {fields.map((field, i) => {
                    if (!field || field.field == null) return null;
                    return (
                      <div key={i}>
                        <dt>{nameOrId(field.field, catalog?.custom_fields)}</dt>
                        <dd>{fieldValue(field.value)}</dd>
                      </div>
                    );
                  })}
                </dl>
              )}
            </dd>
          </div>
        )}
        {content !== null && (
          <div>
            <dt>{t('review.proposed_text')}</dt>
            <dd className="review-document-text" tabIndex={0}>{content || empty}</dd>
          </div>
        )}
        {correspondent && (
          <div className="review-creation">
            <dt>{t('review.new_correspondent')}</dt>
            <dd>{correspondent}</dd>
          </div>
        )}
        {newTags.length > 0 && (
          <div className="review-creation">
            <dt>{t('review.new_tags')}</dt>
            <dd><Tags names={newTags} empty={empty} /></dd>
          </div>
        )}
      </dl>
      {(correspondent || newTags.length > 0) && <small>{t('review.catalog_note')}</small>}
    </section>
  );
}
