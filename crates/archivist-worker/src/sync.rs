//! Paperless metadata / inventory sync into the local mirror.

use std::collections::HashMap;

use anyhow::Result;
use archivist_core::RuntimeSettings;
use archivist_core::Timestamp;
use archivist_db::{
    CatalogScan, DbPool, INVENTORY_SYNC_BATCH_SIZE, ordered_inventory_documents, trigger_cursor,
    upsert_inventory_batch,
};
use archivist_paperless::{PaperlessClient, PaperlessDocumentSummary, PaperlessTag};
use time::Duration as TimeDelta;

use archivist_apply::ensure_tag_cached;

pub(crate) struct PaperlessSyncSnapshot {
    pub(crate) started_at: Timestamp,
    pub(crate) archive: String,
    pub(crate) binding: archivist_db::SyncCursor,
    pub(crate) tags: Vec<PaperlessTag>,
    pub(crate) documents: Vec<PaperlessDocumentSummary>,
}

pub(crate) async fn sync_metadata(
    pool: &DbPool,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
) -> Result<Option<PaperlessSyncSnapshot>> {
    let archive = format!(
        "{}:{}",
        paperless.archive_identity(),
        settings.paperless.active_archive.to_ascii_lowercase()
    );
    let scan = CatalogScan::begin(pool, settings).await?;
    let sync_started_at = Timestamp::now();
    let mut tags = paperless.list_tags().await?;
    // Reuse the already-fetched catalog via `ensure_tag_cached`, which only
    // calls Paperless when a workflow tag is genuinely missing. The previous
    // unconditional `ensure_tag` per workflow tag re-fetched the entire tag
    // catalog every iteration — O(workflow_tags × all_tags). With a few
    // thousand tags that alone overran the 300s trigger-poll timeout, so the
    // poll never completed and document ingestion stalled entirely.
    for workflow_tag in settings.workflow.tags.all() {
        ensure_tag_cached(paperless, &mut tags, workflow_tag).await?;
    }
    // Delta sync: when enabled and a prior cursor exists, fetch only documents
    // modified since the cursor (minus an overlap window to absorb clock skew)
    // instead of the full catalog — mirroring the API sync path. No cursor
    // (first run) or a delta error falls back to a full list. Tags,
    // correspondents and types stay full; they are small relative to documents.
    let mut binding = trigger_cursor(pool, &archive, settings, &tags).await?;
    let delta_cursor = binding
        .since
        .map(|cursor| cursor - TimeDelta::minutes(settings.paperless.delta_sync_overlap_minutes));
    // These four catalog fetches are independent GETs against Paperless; run
    // them concurrently rather than serially. The tag list above must stay
    // sequential because `ensure_tag_cached` mutates it in place.
    let (correspondents, document_types, custom_fields, (_sync_mode, documents)) = tokio::try_join!(
        paperless.list_correspondents(),
        paperless.list_document_types(),
        async { anyhow::Ok(paperless.list_custom_fields().await.ok()) },
        async {
            if settings.paperless.delta_sync_enabled {
                if let Some(cursor) = delta_cursor {
                    match paperless
                        .list_documents_modified_since(&cursor.to_rfc3339())
                        .await
                    {
                        Ok(documents) => anyhow::Ok(("delta", documents)),
                        Err(_) => anyhow::Ok((
                            "full_after_delta_error",
                            paperless.list_documents().await?,
                        )),
                    }
                } else {
                    anyhow::Ok(("full_initial", paperless.list_documents().await?))
                }
            } else {
                anyhow::Ok(("full", paperless.list_documents().await?))
            }
        },
    )?;

    binding.observe_documents(&documents);
    let mut tx = pool.begin().await?;
    if custom_fields.is_none() {
        tracing::warn!("Paperless custom fields unavailable, keeping the previous field catalog");
    }
    if !scan
        .publish(
            &mut tx,
            &tags,
            &correspondents,
            &document_types,
            custom_fields.as_deref(),
        )
        .await?
    {
        tx.rollback().await?;
        return Ok(None);
    }
    // #408: the catalog upserts above are small; commit them now instead of
    // holding one transaction (and every inventory row lock) across the whole
    // document sync, where `claim_jobs`/`complete_job`/`fail_job` queued up
    // behind it.
    tx.commit().await?;
    // O(1) id→name lookups: building this map once avoids the previous
    // O(documents × tags) nested linear scan, which was pure CPU burned inside
    // the sync transaction on instances with many tags/documents.
    let tag_names_by_id: HashMap<i32, &str> =
        tags.iter().map(|tag| (tag.id, tag.name.as_str())).collect();
    // #408: upsert in short, id-ordered batches — each batch locks at most
    // INVENTORY_SYNC_BATCH_SIZE inventory rows, always in ascending id order (the
    // same order `claim_jobs` locks them in), so there is no long-held lock
    // set and no lock-order deadlock with the claim path.
    let ordered = ordered_inventory_documents(&documents);
    for batch in ordered.chunks(INVENTORY_SYNC_BATCH_SIZE) {
        let mut tx = pool.begin().await?;
        if !scan.current_for_batch(&mut tx).await? {
            tx.rollback().await?;
            return Ok(None);
        }
        upsert_inventory_batch(&mut tx, batch, &tag_names_by_id, &settings.workflow.tags).await?;
        tx.commit().await?;
    }
    // Only the poller can acknowledge this scan, after persisting triggers.
    Ok(Some(PaperlessSyncSnapshot {
        started_at: sync_started_at,
        archive,
        binding,
        tags,
        documents,
    }))
}
