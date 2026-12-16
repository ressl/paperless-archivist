//! Replace complete Paperless catalogs without holding a database connection
//! during the upstream requests. The worker and API share one local mirror.

use std::collections::HashSet;

use archivist_core::{PaperlessCustomField, PaperlessNamedEntity, PaperlessTag, fold_catalog_name};

use super::*;

/// A delta is valid only while previously seen tag ids still mean the
/// same thing. The API and worker each save this with their own cursor.
pub struct SyncCursor {
    pub since: Option<Timestamp>,
    pub(crate) tag_binding_hash: Vec<u8>,
    pub(crate) highest_tag_id: i32,
}

impl SyncCursor {
    pub(crate) fn from_row(
        row: Option<PgRow>,
        settings: &RuntimeSettings,
        tags: &[PaperlessTag],
    ) -> Result<Self> {
        let mut names: Vec<_> = tags.iter().map(|t| (t.id, t.name.as_str())).collect();
        names.sort_unstable_by_key(|(id, _)| *id);
        let hash = |entries: &[(i32, &str)]| -> Result<Vec<u8>> {
            let data = serde_json::to_vec(&(
                settings.paperless.archive_identity(),
                &settings.workflow.tags,
                &settings.workflow.enabled_stages,
                entries,
            ))?;
            Ok(Sha256::digest(data).to_vec())
        };
        let tag_binding_hash = hash(&names)?;
        let mut highest_tag_id = names.last().map_or(0, |(id, _)| *id);
        let mut since = None;
        if let Some(row) = row
            && let Some(high) = row.try_get::<Option<i32>, _>("highest_tag_id")?
            && let Some(previous) = row.try_get::<Option<Vec<u8>>, _>("tag_binding_hash")?
        {
            // Newly created tags usually have higher ids. They cannot
            // affect old documents unless an older response already
            // referenced an id that was missing from the catalog.
            let end = names.partition_point(|(id, _)| *id <= high);
            if previous == tag_binding_hash
                || (end < names.len() && previous == hash(&names[..end])?)
            {
                since = row.try_get("cursor_at")?;
                highest_tag_id = highest_tag_id.max(high);
            }
        }
        Ok(Self {
            since,
            tag_binding_hash,
            highest_tag_id,
        })
    }

    /// Remember ids observed on documents even when the tag list was
    /// fetched just before those tags became visible.
    pub fn observe_documents(&mut self, documents: &[archivist_core::PaperlessDocumentSummary]) {
        if let Some(high) = documents.iter().flat_map(|d| &d.tags).max() {
            self.highest_tag_id = self.highest_tag_id.max(*high);
        }
    }
}

/// A ticket is allocated before fetching any pages. An unsuccessful fetch
/// does not invalidate another in-flight scan that can still finish.
pub struct CatalogScan {
    id: i64,
    revision: Uuid,
}

impl CatalogScan {
    pub async fn begin(pool: &DbPool, settings: &RuntimeSettings) -> Result<Self> {
        let id = sqlx::query_scalar(
            "insert into paperless_catalog_sync (issued) values (1)
             on conflict (singleton) do update set issued = paperless_catalog_sync.issued + 1
             returning issued",
        )
        .fetch_one(pool)
        .await?;
        Ok(Self {
            id,
            revision: settings.revision.unwrap_or_default(),
        })
    }

    /// Keep publication and replacement in the same transaction. A stale
    /// response must not recreate a removed ID or delete newer entries.
    /// A missing custom-field response keeps the previous list. A successful
    /// empty response clears it. All other catalogs must be complete.
    pub async fn publish(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        tags: &[PaperlessTag],
        correspondents: &[PaperlessNamedEntity],
        document_types: &[PaperlessNamedEntity],
        custom_fields: Option<&[PaperlessCustomField]>,
    ) -> Result<bool> {
        let live = read_runtime_settings_tx(tx).await?;
        if live.revision.unwrap_or_default() != self.revision {
            return Ok(false);
        }
        let accepted = sqlx::query(
            "update paperless_catalog_sync set published = $1
             where singleton and published < $1 and issued >= $1",
        )
        .bind(self.id)
        .execute(&mut **tx)
        .await?;
        if accepted.rows_affected() == 0 {
            return Ok(false);
        }

        // One statement per catalog. Keep the no-op behavior of the individual
        // upserts so repeated syncs do not rewrite unchanged rows (#302).
        let workflow_tags: HashSet<_> = live
            .workflow
            .tags
            .all()
            .into_iter()
            .map(fold_catalog_name)
            .collect();
        let tags: Vec<_> = tags
            .iter()
            .map(|tag| {
                json!({
                    "id": tag.id,
                    "name": tag.name,
                    "slug": tag.slug,
                    "color": tag.color,
                    "is_workflow": workflow_tags.contains(&fold_catalog_name(&tag.name))
                })
            })
            .collect();
        sqlx::query(
            r#"
            merge into paperless_tags d
            using jsonb_to_recordset($1) s(id integer, name text, slug text, color text, is_workflow boolean)
               on d.id = s.id
            when matched and (d.name, d.slug, d.color, d.is_workflow)
                is distinct from (s.name, s.slug, s.color, s.is_workflow)
              then update set name = s.name, slug = s.slug, color = s.color, is_workflow = s.is_workflow,
                              last_seen_at = now(), updated_at = now()
            when not matched by target then insert (id, name, slug, color, is_workflow)
                values (s.id, s.name, s.slug, s.color, s.is_workflow)
            when not matched by source then delete
            "#,
        )
        .bind(Value::Array(tags))
        .execute(&mut **tx)
        .await?;

        merge_named(tx, "paperless_correspondents", correspondents).await?;
        merge_named(tx, "paperless_document_types", document_types).await?;
        if let Some(fields) = custom_fields {
            sqlx::query(
                r#"
                merge into paperless_custom_fields d
                using jsonb_to_recordset($1) s(id integer, name text, data_type text)
                   on d.id = s.id
                when matched and (d.name, d.data_type) is distinct from (s.name, s.data_type)
                  then update set name = s.name, data_type = s.data_type,
                                  last_seen_at = now(), updated_at = now()
                when not matched by target then insert (id, name, data_type)
                    values (s.id, s.name, s.data_type)
                when not matched by source then delete
                "#,
            )
            .bind(serde_json::to_value(fields)?)
            .execute(&mut **tx)
            .await?;
        }
        Ok(true)
    }

    /// A worker mirrors documents in short batches. Do not use stale tag
    /// names or completion markers after a newer publication between batches.
    pub async fn current_for_batch(&self, tx: &mut Transaction<'_, Postgres>) -> Result<bool> {
        if read_runtime_settings_tx(tx)
            .await?
            .revision
            .unwrap_or_default()
            != self.revision
        {
            return Ok(false);
        }
        let current: Option<i64> = sqlx::query_scalar(
            "select published from paperless_catalog_sync where singleton for share",
        )
        .fetch_optional(&mut **tx)
        .await?;
        Ok(current == Some(self.id))
    }
}

async fn merge_named(
    tx: &mut Transaction<'_, Postgres>,
    table: &'static str,
    entities: &[PaperlessNamedEntity],
) -> Result<()> {
    let table = match table {
        "paperless_correspondents" => "paperless_correspondents",
        "paperless_document_types" => "paperless_document_types",
        _ => return Err(anyhow!("unsupported catalog table")),
    };
    let sql = format!(
        r#"
        merge into {table} d
        using jsonb_to_recordset($1) s(id integer, name text)
           on d.id = s.id
        when matched and d.name is distinct from s.name
          then update set name = s.name, last_seen_at = now(), updated_at = now()
        when not matched by target then insert (id, name) values (s.id, s.name)
        when not matched by source then delete
        "#,
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(serde_json::to_value(entities)?)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
