//! Durable, resumable Paperless PATCH orchestration.
//!
//! A Paperless PATCH cannot be made exactly once across process crashes: the
//! request may have reached Paperless even when the caller never received a
//! response. This module therefore persists an immutable intent before HTTP,
//! marks it in flight immediately before the request, and reconciles ambiguous
//! outcomes with a GET. An existing in-flight intent is never patched again.

use std::collections::BTreeSet;
use std::fmt::{Display, Formatter};
use std::time::Instant;

use anyhow::{Context, Result, anyhow};
use archivist_core::DocumentPatch;
use archivist_db::{
    ApplyIntentInput, ApplyIntentRecord, DbConnection, DbPool, fail_apply_intent,
    finalize_apply_intent, get_apply_intent, get_recoverable_apply_intent_by_source_key,
    get_review_status, list_recoverable_review_apply_intents_for_archive,
    mark_apply_intent_confirmed, mark_review_applied, mark_review_auto_applied,
    prepare_apply_intent, reconcile_apply_intent, release_review_claim,
    release_transient_apply_intent, try_lock_apply_source,
};
use archivist_paperless::{
    PaperlessClient, PaperlessDocumentDetail, PaperlessError, canonical_custom_fields,
    document_date_equals, document_matches_patch,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct ApplyRequest {
    pub source: String,
    pub source_key: String,
    pub owner_type: String,
    pub owner_id: String,
    pub paperless_document_id: i32,
    pub run_id: Option<Uuid>,
    pub job_id: Option<Uuid>,
    pub review_id: Option<Uuid>,
    pub patch: DocumentPatch,
    pub before: Option<Value>,
    pub metadata: Value,
    pub review_revert_status: Option<String>,
    /// The first execution merges against this snapshot. Replays use the
    /// immutable body and its separately persisted dispatch snapshot.
    pub review_precondition: Option<ReviewApplyPrecondition>,
    /// Retry once without custom fields when Paperless explicitly rejects that
    /// part of the request with HTTP 400. The rejected attempt remains audited.
    pub allow_custom_fields_fallback: bool,
}

/// Another process still owns this logical apply. Callers must retry rather
/// than treating lock contention as a permanent document failure.
#[derive(Debug, Clone, Copy)]
pub struct ApplySourceBusy;

impl Display for ApplySourceBusy {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Paperless apply source is already executing")
    }
}

impl std::error::Error for ApplySourceBusy {}

pub const ARCHIVE_IDENTITY_KEY: &str = "archive_identity";

pub use archivist_db::ApplyArchiveMismatch;

/// Must run before *any* Paperless request, including object creation and
/// reconciliation. An unbound legacy record is deliberately not adopted.
pub fn ensure_review_archive(baseline: &Value, client: &PaperlessClient) -> Result<()> {
    if baseline.get(ARCHIVE_IDENTITY_KEY).and_then(Value::as_str)
        != Some(client.archive_identity().as_str())
    {
        return Err(ApplyArchiveMismatch.into());
    }
    Ok(())
}

pub fn review_apply_baseline_for_archive(
    document: &PaperlessDocumentDetail,
    client: &PaperlessClient,
) -> Value {
    let mut baseline = review_apply_baseline(document);
    baseline[ARCHIVE_IDENTITY_KEY] = json!(client.archive_identity());
    baseline
}

/// Field-scoped snapshot taken before a model call or a human review.
#[derive(Debug, Clone)]
pub struct ReviewApplyPrecondition {
    pub baseline: Value,
    pub tag_operations: ReviewTagOperations,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReviewTagOperations {
    pub additions: Vec<i32>,
    pub removals: Vec<i32>,
}

/// Keep manual approval, automatic approval and job completion on the same
/// workflow tag policy. A drain can reuse its catalog across multiple reviews.
pub async fn ensure_tag_cached(
    client: &PaperlessClient,
    cache: &mut Vec<archivist_paperless::PaperlessTag>,
    name: &str,
) -> Result<archivist_paperless::PaperlessTag> {
    if let Some(tag) = cache
        .iter()
        .find(|t| archivist_core::catalog_names_equal(&t.name, name))
    {
        return Ok(tag.clone());
    }
    let created = client.ensure_tag(name).await?;
    if !cache.iter().any(|t| t.id == created.id) {
        cache.push(created.clone());
    }
    Ok(created)
}

pub async fn completion_tag_operations(
    pool: &DbPool,
    client: &PaperlessClient,
    catalog: &mut Vec<archivist_paperless::PaperlessTag>,
    workflow: &archivist_core::WorkflowSettings,
    stage: archivist_core::Stage,
    job_id: Option<Uuid>,
) -> Result<ReviewTagOperations> {
    let tags = &workflow.tags;
    let workflow_complete = match job_id {
        Some(id) => {
            archivist_db::job_completes_workflow(pool, id, &workflow.enabled_stages).await?
        }
        None => false,
    };
    let mut operations = ReviewTagOperations::default();
    for name in tags
        .completion_tag_for_stage(stage)
        .into_iter()
        .chain(workflow_complete.then_some(tags.completion_processed.as_str()))
        .filter(|name| !name.trim().is_empty())
    {
        operations
            .additions
            .push(ensure_tag_cached(client, catalog, name).await?.id);
    }
    let mut triggers = tags.trigger_tags_requesting_stage(stage);
    if workflow_complete {
        triggers.push(&tags.trigger_process);
    }
    for tag in catalog {
        if triggers
            .iter()
            .any(|name| archivist_core::catalog_names_equal(&tag.name, name))
        {
            operations.removals.push(tag.id);
        }
    }
    operations.additions.sort_unstable();
    operations.additions.dedup();
    Ok(operations)
}

/// A safe, user-actionable refusal to overwrite fields changed after review
/// creation. Only field names are retained; values never enter the error or
/// conflict audit event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewApplyConflict {
    fields: Vec<String>,
}

impl ReviewApplyConflict {
    pub fn fields(&self) -> &[String] {
        &self.fields
    }
}

impl Display for ReviewApplyConflict {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "review conflicts with newer Paperless changes in: {}",
            self.fields.join(", ")
        )
    }
}

impl std::error::Error for ReviewApplyConflict {}

/// Capture every patchable field so a reviewer may safely edit additional
/// fields before approval. Potentially sensitive strings and custom-field
/// values are represented by deterministic SHA-256 fingerprints.
pub fn review_apply_baseline(document: &PaperlessDocumentDetail) -> Value {
    let mut baseline = Map::new();
    baseline.insert("tags".to_owned(), json!(normalized_tags(&document.tags)));
    baseline.insert("content".to_owned(), json!(fingerprint(&document.content)));
    baseline.insert("title".to_owned(), json!(fingerprint(&document.title)));
    baseline.insert("correspondent".to_owned(), json!(document.correspondent));
    baseline.insert("document_type".to_owned(), json!(document.document_type));
    baseline.insert("created".to_owned(), json!(fingerprint(&document.created)));
    baseline.insert(
        "custom_fields".to_owned(),
        json!(fingerprint_custom_fields(&document.custom_fields)),
    );
    Value::Object(baseline)
}

/// Resolve a review patch against the latest Paperless document. Scalar
/// fields use optimistic concurrency; tags use a three-way set merge so
/// unrelated additions/removals made in Paperless are preserved.
pub fn resolve_review_patch(
    baseline: &Value,
    mut desired: DocumentPatch,
    current: &PaperlessDocumentDetail,
    tag_operations: &ReviewTagOperations,
) -> std::result::Result<DocumentPatch, ReviewApplyConflict> {
    let mut conflicts = Vec::new();

    check_fingerprinted_field(
        baseline,
        "content",
        desired.content.as_ref(),
        &current.content,
        &mut conflicts,
    );
    check_fingerprinted_field(
        baseline,
        "title",
        desired.title.as_ref(),
        &current.title,
        &mut conflicts,
    );
    check_plain_field(
        baseline,
        "correspondent",
        desired.correspondent.as_ref(),
        &current.correspondent,
        &mut conflicts,
    );
    check_plain_field(
        baseline,
        "document_type",
        desired.document_type.as_ref(),
        &current.document_type,
        &mut conflicts,
    );
    check_fingerprinted_field(
        baseline,
        "created",
        desired.created.as_ref(),
        &current.created,
        &mut conflicts,
    );
    check_custom_fields(
        baseline,
        desired.custom_fields.as_ref(),
        &current.custom_fields,
        &mut conflicts,
    );

    let baseline_tags = baseline
        .get("tags")
        .and_then(|value| serde_json::from_value::<Vec<i32>>(value.clone()).ok());
    if baseline_tags.is_none() {
        conflicts.push("tags".to_owned());
    }

    conflicts.sort();
    conflicts.dedup();
    if !conflicts.is_empty() {
        return Err(ReviewApplyConflict { fields: conflicts });
    }

    if desired.content.as_ref() == current.content.as_ref() {
        desired.content = None;
    }
    if desired.title.as_ref() == current.title.as_ref() {
        desired.title = None;
    }
    if desired
        .correspondent
        .as_ref()
        .is_some_and(|value| value == &current.correspondent)
    {
        desired.correspondent = None;
    }
    if desired
        .document_type
        .as_ref()
        .is_some_and(|value| value == &current.document_type)
    {
        desired.document_type = None;
    }
    if desired
        .created
        .as_deref()
        .is_some_and(|date| document_date_equals(current.created.as_deref(), date))
    {
        desired.created = None;
    }
    if desired.custom_fields.as_ref().is_some_and(|value| {
        canonical_custom_fields(value) == canonical_custom_fields(&current.custom_fields)
    }) {
        desired.custom_fields = None;
    }

    let baseline_tags = BTreeSet::from_iter(baseline_tags.unwrap_or_default());
    let desired_tags = desired
        .tags
        .as_ref()
        .map(|tags| BTreeSet::from_iter(tags.iter().copied()))
        .unwrap_or_else(|| baseline_tags.clone());
    let review_additions = desired_tags
        .difference(&baseline_tags)
        .copied()
        .collect::<BTreeSet<_>>();
    let review_removals = baseline_tags
        .difference(&desired_tags)
        .copied()
        .collect::<BTreeSet<_>>();
    let mut merged = BTreeSet::from_iter(current.tags.iter().copied());
    merged.extend(review_additions);
    merged.extend(tag_operations.additions.iter().copied());
    for removed in review_removals.iter().chain(tag_operations.removals.iter()) {
        merged.remove(removed);
    }
    let merged = merged.into_iter().collect::<Vec<_>>();
    desired.tags = (merged != normalized_tags(&current.tags)).then_some(merged);
    Ok(desired)
}

fn check_fingerprinted_field(
    baseline: &Value,
    field: &str,
    desired: Option<&String>,
    current: &Option<String>,
    conflicts: &mut Vec<String>,
) {
    let Some(desired) = desired else {
        return;
    };
    if current.as_ref() == Some(desired) {
        return;
    }
    let matches_baseline = baseline
        .get(field)
        .and_then(Value::as_str)
        .is_some_and(|expected| expected == fingerprint(current));
    if !matches_baseline {
        conflicts.push(field.to_owned());
    }
}

fn check_plain_field<T: Serialize + PartialEq>(
    baseline: &Value,
    field: &str,
    desired: Option<&T>,
    current: &T,
    conflicts: &mut Vec<String>,
) {
    let Some(desired) = desired else {
        return;
    };
    if desired == current {
        return;
    }
    let matches_baseline = baseline
        .get(field)
        .is_some_and(|expected| *expected == serde_json::to_value(current).unwrap_or(Value::Null));
    if !matches_baseline {
        conflicts.push(field.to_owned());
    }
}

fn check_custom_fields(
    baseline: &Value,
    desired: Option<&Value>,
    current: &Value,
    conflicts: &mut Vec<String>,
) {
    let Some(desired) = desired else {
        return;
    };
    if canonical_custom_fields(desired) == canonical_custom_fields(current) {
        return;
    }
    let matches_baseline = baseline
        .get("custom_fields")
        .and_then(Value::as_str)
        .is_some_and(|expected| expected == fingerprint_custom_fields(current));
    if !matches_baseline {
        conflicts.push("custom_fields".to_owned());
    }
}

fn normalized_tags(tags: &[i32]) -> Vec<i32> {
    BTreeSet::from_iter(tags.iter().copied())
        .into_iter()
        .collect()
}

fn fingerprint<T: Serialize>(value: &T) -> String {
    let bytes = serde_json::to_vec(value).expect("serializing a baseline value cannot fail");
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

fn fingerprint_custom_fields(value: &Value) -> String {
    fingerprint(&canonical_custom_fields(value))
}

#[derive(Debug, Clone)]
pub enum ApplyExecution {
    Confirmed {
        attempt_id: Uuid,
        applied_patch: DocumentPatch,
        custom_fields_dropped: bool,
    },
    Reconciled {
        attempt_id: Uuid,
        applied_patch: DocumentPatch,
        custom_fields_dropped: bool,
    },
    Finalized {
        attempt_id: Uuid,
        applied_patch: DocumentPatch,
        custom_fields_dropped: bool,
    },
}

#[derive(Debug, Clone, Default)]
pub struct RecoverySummary {
    pub examined: usize,
    pub applied: usize,
    pub failed_settled: usize,
    pub deferred: usize,
}

impl ApplyExecution {
    pub fn attempt_id(&self) -> Uuid {
        match self {
            Self::Confirmed { attempt_id, .. }
            | Self::Reconciled { attempt_id, .. }
            | Self::Finalized { attempt_id, .. } => *attempt_id,
        }
    }

    pub fn applied_patch(&self) -> &DocumentPatch {
        match self {
            Self::Confirmed { applied_patch, .. }
            | Self::Reconciled { applied_patch, .. }
            | Self::Finalized { applied_patch, .. } => applied_patch,
        }
    }

    pub fn custom_fields_dropped(&self) -> bool {
        match self {
            Self::Confirmed {
                custom_fields_dropped,
                ..
            }
            | Self::Reconciled {
                custom_fields_dropped,
                ..
            }
            | Self::Finalized {
                custom_fields_dropped,
                ..
            } => *custom_fields_dropped,
        }
    }
}

/// Hash the exact serialized PATCH body. `DocumentPatch` is a struct, so its
/// field order is stable and no map canonicalization ambiguity is introduced.
pub fn patch_hash(patch: &DocumentPatch) -> Result<String> {
    let bytes = serde_json::to_vec(patch).context("serialize Paperless patch for hashing")?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(bytes))))
}

/// A confirmed change must stay successful even if the optional local
/// inventory refresh fails. The next ordinary sync will pick it up.
async fn refresh_inventory(
    connection: &mut DbConnection,
    client: &PaperlessClient,
    document_id: i32,
    document: &PaperlessDocumentDetail,
) {
    if document.id == document_id
        && let Err(error) = archivist_db::refresh_applied_document(
            connection,
            &client.archive_identity(),
            &document.inventory_summary(),
        )
        .await
    {
        tracing::warn!(document_id, %error, "deferred inventory update until next sync");
    }
}

/// Serialize read/modify/write tag maintenance with all document applies.
pub async fn update_document_tags(
    pool: &DbPool,
    client: &PaperlessClient,
    document_id: i32,
    additions: &[i32],
    removals: &[i32],
) -> Result<()> {
    let key = format!("document:{}:{document_id}", client.archive_identity());
    let mut guard = try_lock_apply_source(pool, &key)
        .await?
        .ok_or(ApplySourceBusy)?;
    let result = client
        .add_and_remove_tags(document_id, additions, removals)
        .await;
    if let Ok(document) = &result {
        refresh_inventory(guard.connection(), client, document_id, document).await;
    }
    guard.release().await?;
    result.map(|_| ())
}

pub async fn apply_document(
    pool: &DbPool,
    client: &PaperlessClient,
    request: ApplyRequest,
) -> Result<ApplyExecution> {
    apply_document_with_objects(pool, client, request, None).await
}

pub async fn apply_document_with_objects(
    pool: &DbPool,
    client: &PaperlessClient,
    mut request: ApplyRequest,
    objects: Option<(&PendingNewObjects, NewObjectPolicy<'_>)>,
) -> Result<ApplyExecution> {
    let archive = client.archive_identity();
    // Pending catalog objects add business tags later. Keep the original
    // workflow operations separate so we can identify marker-only writes.
    let workflow_tags = request
        .review_precondition
        .as_ref()
        .map(|p| p.tag_operations.clone())
        .unwrap_or_default();
    if let Some(bound) = request.metadata.get(ARCHIVE_IDENTITY_KEY)
        && bound.as_str() != Some(archive.as_str())
    {
        return Err(ApplyArchiveMismatch.into());
    }
    request
        .metadata
        .as_object_mut()
        .ok_or_else(|| anyhow!("apply metadata must be an object"))?
        .insert(ARCHIVE_IDENTITY_KEY.to_owned(), json!(archive));
    let Some(mut guard) = try_lock_apply_source(pool, &request.source_key).await? else {
        return Err(ApplySourceBusy.into());
    };
    let result = async {
        if !guard
            .try_lock_document(&archive, request.paperless_document_id)
            .await?
        {
            return Err(ApplySourceBusy.into());
        }
        if let Some(precondition) = &request.review_precondition {
            ensure_review_archive(&precondition.baseline, client)?;
        }
        if let Some(id) = request.review_id {
            archivist_db::ensure_review_claim(guard.connection(), id, &request.metadata).await?;
        }
        let mut current = client
            .get_document(request.paperless_document_id)
            .await
            .context("read latest Paperless document for concurrency check")?;
        if let Some(mut precondition) = request.review_precondition.take() {
            if let Some((pending, policy)) = objects.filter(|(p, _)| !p.is_empty()) {
                // Materializing a proposed tag or correspondent is itself a
                // write. A policy change can arrive during the document GET.
                if request.source == "worker_auto" || request.source == "autopilot_drain" {
                    let live = archivist_db::get_runtime_settings_from(guard.connection()).await?;
                    archivist_db::check_automatic_write(
                        &live,
                        &archive,
                        archivist_db::AutomaticWrite::from_metadata(
                            &request.source,
                            &request.metadata,
                        )?,
                    )?;
                }
                // Check *all* intended fields before creating catalog objects.
                // A proposed correspondent has no numeric id yet.
                resolve_review_patch(
                    &precondition.baseline,
                    request.patch.clone(),
                    &current,
                    &precondition.tag_operations,
                )?;
                if policy.allow_new_correspondents
                    && pending.correspondent.is_some()
                    && request.patch.correspondent.is_none()
                    && precondition.baseline.get("correspondent")
                        != Some(&json!(current.correspondent))
                {
                    return Err(ReviewApplyConflict {
                        fields: vec!["correspondent".to_owned()],
                    }
                    .into());
                }
                let ids =
                    materialize_pending_new_objects(client, pending, policy, &mut request.patch)
                        .await?;
                precondition.tag_operations.additions.extend(ids);
                current = client.get_document(request.paperless_document_id).await?;
            }
            request.patch = resolve_review_patch(
                &precondition.baseline,
                request.patch,
                &current,
                &precondition.tag_operations,
            )?;
        }
        request.metadata["business_tags"] =
            json!(request.patch.tags.as_deref().is_some_and(|written| {
                let mut markers_only = BTreeSet::from_iter(current.tags.iter().copied());
                markers_only.extend(workflow_tags.additions);
                for removed in workflow_tags.removals {
                    markers_only.remove(&removed);
                }
                markers_only != BTreeSet::from_iter(written.iter().copied())
            }));
        request.metadata["dispatch_baseline"] = review_apply_baseline(&current);
        request.before = Some(audit_before_for_patch(&current, &request.patch));
        apply_document_inner(guard.connection(), client, request, false).await
    }
    .await;
    guard.release().await?;
    result
}

/// Resume an unfinished logical source using its persisted body. Job callers
/// invoke this before rebuilding/pruning a patch after lease loss.
pub async fn resume_apply_source(
    pool: &DbPool,
    client: &PaperlessClient,
    source_key: &str,
) -> Result<Option<ApplyExecution>> {
    resume_source(pool, client, source_key, None, true).await
}

pub async fn resume_job_apply(
    pool: &DbPool,
    client: &PaperlessClient,
    source_key: &str,
    lease_owner: &str,
    allow_dispatch: bool,
) -> Result<Option<ApplyExecution>> {
    resume_source(pool, client, source_key, Some(lease_owner), allow_dispatch).await
}

pub async fn reconcile_job_source(
    pool: &DbPool,
    client: &PaperlessClient,
    source_key: &str,
) -> Result<Option<ApplyExecution>> {
    resume_source(pool, client, source_key, None, false).await
}

async fn resume_source(
    pool: &DbPool,
    client: &PaperlessClient,
    source_key: &str,
    lease_owner: Option<&str>,
    allow_dispatch: bool,
) -> Result<Option<ApplyExecution>> {
    let Some(mut guard) = try_lock_apply_source(pool, source_key).await? else {
        return Err(ApplySourceBusy.into());
    };
    let result = async {
        let Some(intent) =
            get_recoverable_apply_intent_by_source_key(guard.connection(), source_key).await?
        else {
            return Ok(None);
        };
        ensure_review_archive(&intent.metadata, client)?;
        if !guard
            .try_lock_document(&client.archive_identity(), intent.paperless_document_id)
            .await?
        {
            return Err(ApplySourceBusy.into());
        }
        let mut request = request_from_intent(&intent)?;
        if intent.state == "prepared" {
            if !allow_dispatch {
                if lease_owner.is_some() {
                    archivist_db::defer_automatic_apply(
                        guard.connection(),
                        intent.attempt_id,
                        &intent.owner_id,
                    )
                    .await?;
                }
                return Ok(None);
            }
            if let Some(owner) = lease_owner {
                request.owner_id = owner.to_owned();
            }
        }
        match apply_document_inner(guard.connection(), client, request, false).await {
            Err(error)
                if lease_owner.is_some() && error.is::<archivist_db::AutomaticWriteDisabled>() =>
            {
                // As with a retry already disabled at claim time, let the job
                // produce a proposal for manual review under the new policy.
                Ok(None)
            }
            other => other.map(Some),
        }
    }
    .await;
    guard.release().await?;
    result
}

/// Replaying a persisted body is safe only while the fields it replaces
/// still have their dispatch values. In particular an absolute tags array
/// cannot be replayed on top of a different set of tags.
fn changed_dispatch_fields(
    intent: &ApplyIntentRecord,
    current: &PaperlessDocumentDetail,
) -> Vec<String> {
    let snapshot = intent.metadata.get("dispatch_baseline");
    let now = review_apply_baseline(current);
    intent
        .patch
        .as_object()
        .into_iter()
        .flat_map(|p| p.keys())
        .filter(|key| {
            let expected = snapshot.and_then(|s| s.get(key.as_str()));
            expected.is_none() || expected != now.get(key.as_str())
        })
        .cloned()
        .collect()
}

async fn apply_document_inner(
    connection: &mut DbConnection,
    client: &PaperlessClient,
    mut request: ApplyRequest,
    mut custom_fields_dropped: bool,
) -> Result<ApplyExecution> {
    let mut check_replay = request.metadata.get("dispatch_baseline").is_none();
    loop {
        let patch = serde_json::to_value(&request.patch)
            .context("serialize Paperless patch for apply intent")?;
        let intent = prepare_apply_intent(
            &mut *connection,
            &ApplyIntentInput {
                source: request.source.clone(),
                source_key: request.source_key.clone(),
                owner_type: request.owner_type.clone(),
                owner_id: request.owner_id.clone(),
                paperless_document_id: request.paperless_document_id,
                run_id: request.run_id,
                job_id: request.job_id,
                review_id: request.review_id,
                patch_hash: patch_hash(&request.patch)?,
                patch,
                before: request.before.clone(),
                metadata: request.metadata.clone(),
                review_revert_status: request.review_revert_status.clone(),
            },
        )
        .await?;

        ensure_review_archive(&intent.metadata, client)?;

        match intent.state.as_str() {
            "confirmed" => {
                return Ok(ApplyExecution::Confirmed {
                    attempt_id: intent.attempt_id,
                    applied_patch: request.patch,
                    custom_fields_dropped,
                });
            }
            "reconciled" => {
                return Ok(ApplyExecution::Reconciled {
                    attempt_id: intent.attempt_id,
                    applied_patch: request.patch,
                    custom_fields_dropped,
                });
            }
            "finalized" => {
                return Ok(ApplyExecution::Finalized {
                    attempt_id: intent.attempt_id,
                    applied_patch: request.patch,
                    custom_fields_dropped,
                });
            }
            "failed" => {
                return Err(anyhow!(
                    "Paperless apply attempt {} already failed: {}",
                    intent.attempt_id,
                    intent.last_error.as_deref().unwrap_or("unknown error")
                ));
            }
            "in_flight" => {
                return reconcile_existing(
                    &mut *connection,
                    client,
                    &request,
                    &intent,
                    custom_fields_dropped,
                )
                .await;
            }
            "prepared" => {
                if let Some(review_id) = intent.review_id {
                    archivist_db::ensure_review_claim(
                        &mut *connection,
                        review_id,
                        &intent.metadata,
                    )
                    .await?;
                }
                if check_replay
                    || request.metadata.get("dispatch_baseline")
                        != intent.metadata.get("dispatch_baseline")
                {
                    let document = client.get_document(intent.paperless_document_id).await?;
                    let fields = changed_dispatch_fields(&intent, &document);
                    if !fields.is_empty() {
                        let conflict = ReviewApplyConflict { fields };
                        fail_apply_intent(
                            &mut *connection,
                            intent.attempt_id,
                            &intent.owner_id,
                            &conflict.to_string(),
                        )
                        .await?;
                        return Err(conflict.into());
                    }
                }
            }
            state => return Err(anyhow!("unknown Paperless apply state {state}")),
        }

        if !archivist_db::claim_apply_dispatch(
            connection,
            &intent,
            &request.owner_id,
            &client.archive_identity(),
        )
        .await?
        {
            let current = get_apply_intent(&mut *connection, intent.attempt_id)
                .await?
                .ok_or_else(|| anyhow!("Paperless apply intent disappeared after claim race"))?;
            if current.state == "prepared" {
                return Err(ApplySourceBusy.into());
            }
            return resume_existing(
                &mut *connection,
                client,
                &request,
                current,
                custom_fields_dropped,
            )
            .await;
        }

        let started = Instant::now();
        let result = client
            .patch_document(request.paperless_document_id, &request.patch)
            .await;
        let duration_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
        match result {
            Ok(document) => {
                let response = serde_json::to_value(&document)
                    .context("serialize confirmed Paperless response")?;
                if mark_apply_intent_confirmed(
                    &mut *connection,
                    intent.attempt_id,
                    &request.owner_id,
                    Some(response),
                    duration_ms,
                )
                .await?
                {
                    refresh_inventory(connection, client, request.paperless_document_id, &document)
                        .await;
                    return Ok(ApplyExecution::Confirmed {
                        attempt_id: intent.attempt_id,
                        applied_patch: request.patch,
                        custom_fields_dropped,
                    });
                }
                let current = get_apply_intent(&mut *connection, intent.attempt_id)
                    .await?
                    .ok_or_else(|| anyhow!("Paperless apply intent disappeared after PATCH"))?;
                return resume_existing(
                    &mut *connection,
                    client,
                    &request,
                    current,
                    custom_fields_dropped,
                )
                .await;
            }
            Err(patch_error) => match client.get_document(request.paperless_document_id).await {
                Ok(document) if document_matches_patch(&document, &request.patch) => {
                    let response = serde_json::to_value(&document)
                        .context("serialize reconciled Paperless response")?;
                    if archivist_db::reconcile_apply_intent_with_duration(
                        &mut *connection,
                        intent.attempt_id,
                        &request.owner_id,
                        Some(response),
                        Some(duration_ms),
                    )
                    .await?
                    {
                        refresh_inventory(
                            connection,
                            client,
                            request.paperless_document_id,
                            &document,
                        )
                        .await;
                        return Ok(ApplyExecution::Reconciled {
                            attempt_id: intent.attempt_id,
                            applied_patch: request.patch,
                            custom_fields_dropped,
                        });
                    }
                    let current = get_apply_intent(&mut *connection, intent.attempt_id)
                        .await?
                        .ok_or_else(|| {
                            anyhow!("Paperless apply intent disappeared during reconciliation")
                        })?;
                    return resume_existing(
                        &mut *connection,
                        client,
                        &request,
                        current,
                        custom_fields_dropped,
                    )
                    .await;
                }
                Ok(_) => {
                    let message = format!(
                        "ambiguous Paperless PATCH did not match current document: {patch_error:#}"
                    );
                    // A 5xx/network/timeout whose follow-up GET shows the
                    // document unchanged did not apply: keep the attempt
                    // retryable (bounded) instead of blocking this patch
                    // forever. Only definitive failures become terminal. #389
                    if is_transient_paperless_error(&patch_error)
                        && release_transient_apply_intent(
                            &mut *connection,
                            intent.attempt_id,
                            &request.owner_id,
                            &message,
                            MAX_TRANSIENT_APPLY_RETRIES,
                        )
                        .await?
                    {
                        return Err(patch_error.context(format!(
                            "transient Paperless PATCH failure; attempt {} will be retried",
                            intent.attempt_id
                        )));
                    }
                    archivist_db::fail_apply_intent_with_duration(
                        &mut *connection,
                        intent.attempt_id,
                        &request.owner_id,
                        &message,
                        Some(duration_ms),
                    )
                    .await?;

                    if request.allow_custom_fields_fallback
                        && request.patch.custom_fields.is_some()
                        && is_custom_fields_bad_request(&patch_error)
                    {
                        request.patch.custom_fields = None;
                        request.allow_custom_fields_fallback = false;
                        check_replay = true;
                        custom_fields_dropped = true;
                        continue;
                    }
                    return Err(anyhow!(message));
                }
                Err(read_error) => {
                    return Err(read_error.context(format!(
                        "Paperless PATCH outcome is ambiguous and reconciliation failed; attempt {} remains in flight: patch={patch_error:#}",
                        intent.attempt_id
                    )));
                }
            },
        }
    }
}

/// Resume review-backed intents after a process crash. Each row is handled
/// independently so one unavailable document cannot block the rest of the
/// recovery batch. Direct job intents are intentionally resumed by the normal
/// job lease/retry path and are not returned by the DB query.
pub async fn recover_review_apply_intents(
    pool: &DbPool,
    client: &PaperlessClient,
    limit: i64,
) -> Result<RecoverySummary> {
    let intents =
        list_recoverable_review_apply_intents_for_archive(pool, limit, &client.archive_identity())
            .await?;
    let mut summary = RecoverySummary {
        examined: intents.len(),
        ..RecoverySummary::default()
    };

    for intent in intents {
        let Some(mut guard) = try_lock_apply_source(pool, &intent.source_key).await? else {
            summary.deferred += 1;
            continue;
        };
        if !guard
            .try_lock_document(&client.archive_identity(), intent.paperless_document_id)
            .await?
        {
            guard.release().await?;
            summary.deferred += 1;
            continue;
        }
        let result =
            recover_review_apply_intent(guard.connection(), client, intent.attempt_id).await;
        guard.release().await?;
        match result {
            Ok(ReviewIntentRecovery::Applied) => summary.applied += 1,
            Ok(ReviewIntentRecovery::FailedSettled) => summary.failed_settled += 1,
            Ok(ReviewIntentRecovery::AlreadyFinalized) => {}
            Err(error) => {
                summary.deferred += 1;
                tracing::warn!(
                    attempt_id = %intent.attempt_id,
                    error = %error,
                    "Paperless review intent remains deferred"
                );
            }
        }
    }
    Ok(summary)
}

enum ReviewIntentRecovery {
    Applied,
    FailedSettled,
    AlreadyFinalized,
}

async fn recover_review_apply_intent(
    connection: &mut DbConnection,
    client: &PaperlessClient,
    attempt_id: Uuid,
) -> Result<ReviewIntentRecovery> {
    // The listing is only a candidate snapshot. Re-read after obtaining
    // exclusive execution ownership, including before settling a failure.
    let intent = get_apply_intent(&mut *connection, attempt_id)
        .await?
        .ok_or_else(|| anyhow!("Paperless review intent disappeared"))?;
    ensure_review_archive(&intent.metadata, client)?;
    if intent.finalized_at.is_some() {
        return Ok(ReviewIntentRecovery::AlreadyFinalized);
    }
    if intent.state == "failed" {
        settle_failed_review(&mut *connection, &intent, None).await?;
        return Ok(ReviewIntentRecovery::FailedSettled);
    }
    let request = request_from_intent(&intent)?;
    match apply_document_inner(&mut *connection, client, request, false).await {
        Ok(execution) => {
            settle_applied_review(&mut *connection, &intent, execution.attempt_id()).await?;
            Ok(ReviewIntentRecovery::Applied)
        }
        Err(error) => {
            if let Some(current) = get_apply_intent(&mut *connection, attempt_id).await?
                && current.state == "failed"
            {
                let fields = error
                    .downcast_ref::<ReviewApplyConflict>()
                    .map(ReviewApplyConflict::fields);
                settle_failed_review(&mut *connection, &current, fields).await?;
                return Ok(ReviewIntentRecovery::FailedSettled);
            }
            Err(error)
        }
    }
}

fn request_from_intent(intent: &ApplyIntentRecord) -> Result<ApplyRequest> {
    let patch: DocumentPatch = serde_json::from_value(intent.patch.clone())
        .context("decode persisted Paperless apply patch")?;
    // The intent remains the source of the original dispatch snapshot. An
    // absent request snapshot forces a fresh read for prepared replays.
    let mut metadata = intent.metadata.clone();
    if let Some(object) = metadata.as_object_mut() {
        object.remove("dispatch_baseline");
    }
    Ok(ApplyRequest {
        source: intent.source.clone(),
        source_key: intent.source_key.clone(),
        owner_type: intent.owner_type.clone(),
        // Preserve the initiating actor. The durable row already fences the
        // attempt; changing this value would lose a human reviewer ID.
        owner_id: intent.owner_id.clone(),
        paperless_document_id: intent.paperless_document_id,
        run_id: intent.run_id,
        job_id: intent.job_id,
        review_id: intent.review_id,
        patch,
        before: intent.before.clone(),
        metadata,
        review_revert_status: intent.review_revert_status.clone(),
        review_precondition: None,
        allow_custom_fields_fallback: false,
    })
}

async fn settle_applied_review(
    connection: &mut DbConnection,
    intent: &ApplyIntentRecord,
    attempt_id: Uuid,
) -> Result<()> {
    let review_id = intent
        .review_id
        .ok_or_else(|| anyhow!("review apply intent has no review ID"))?;
    let status = get_review_status(&mut *connection, review_id)
        .await?
        .ok_or_else(|| anyhow!("review apply intent references a missing review"))?;
    if status != "applying" && status != "applied" {
        return Err(anyhow!(
            "cannot finalize successful review apply while review is {status}"
        ));
    }
    match intent.source.as_str() {
        "human_review" => {
            let actor_id = Uuid::parse_str(&intent.owner_id)
                .context("persisted human review owner is not a UUID")?;
            mark_review_applied(&mut *connection, review_id, actor_id).await?;
        }
        "autopilot_drain" => mark_review_auto_applied(&mut *connection, review_id).await?,
        source => return Err(anyhow!("unknown review apply source {source}")),
    }
    if get_review_status(&mut *connection, review_id)
        .await?
        .as_deref()
        != Some("applied")
    {
        return Err(anyhow!("review did not reach applied during recovery"));
    }
    finalize_apply_intent(&mut *connection, attempt_id).await?;
    Ok(())
}

async fn settle_failed_review(
    connection: &mut DbConnection,
    intent: &ApplyIntentRecord,
    fields: Option<&[String]>,
) -> Result<()> {
    let review_id = intent
        .review_id
        .context("review apply intent has no review ID")?;
    let claim = intent
        .metadata
        .get("apply_claim_id")
        .and_then(Value::as_str)
        .map(Uuid::parse_str)
        .transpose()?;
    let revert_to = match intent.source.as_str() {
        "human_review" => intent
            .review_revert_status
            .as_deref()
            .context("failed human review intent has no safe revert status")?,
        "autopilot_drain" => "pending",
        source => return Err(anyhow!("unknown review apply source {source}")),
    };
    release_review_claim(
        connection,
        review_id,
        claim,
        revert_to,
        Some(intent.attempt_id),
        fields,
    )
    .await?;
    Ok(())
}

async fn reconcile_existing(
    connection: &mut DbConnection,
    client: &PaperlessClient,
    request: &ApplyRequest,
    intent: &ApplyIntentRecord,
    custom_fields_dropped: bool,
) -> Result<ApplyExecution> {
    let document = client
        .get_document(request.paperless_document_id)
        .await
        .with_context(|| {
            format!(
                "reconcile in-flight Paperless apply attempt {}",
                intent.attempt_id
            )
        })?;
    if !document_matches_patch(&document, &request.patch) {
        let message = format!(
            "ambiguous in-flight Paperless apply attempt {} does not match current document",
            intent.attempt_id
        );
        fail_apply_intent(
            &mut *connection,
            intent.attempt_id,
            &request.owner_id,
            &message,
        )
        .await?;
        return Err(anyhow!(message));
    }
    let response = serde_json::to_value(&document).context("serialize reconciled document")?;
    if reconcile_apply_intent(
        &mut *connection,
        intent.attempt_id,
        &request.owner_id,
        Some(response),
    )
    .await?
    {
        refresh_inventory(connection, client, request.paperless_document_id, &document).await;
    }
    Ok(ApplyExecution::Reconciled {
        attempt_id: intent.attempt_id,
        applied_patch: request.patch.clone(),
        custom_fields_dropped,
    })
}

async fn resume_existing(
    connection: &mut DbConnection,
    client: &PaperlessClient,
    request: &ApplyRequest,
    intent: ApplyIntentRecord,
    custom_fields_dropped: bool,
) -> Result<ApplyExecution> {
    match intent.state.as_str() {
        "in_flight" => {
            reconcile_existing(
                &mut *connection,
                client,
                request,
                &intent,
                custom_fields_dropped,
            )
            .await
        }
        "confirmed" => Ok(ApplyExecution::Confirmed {
            attempt_id: intent.attempt_id,
            applied_patch: request.patch.clone(),
            custom_fields_dropped,
        }),
        "reconciled" => Ok(ApplyExecution::Reconciled {
            attempt_id: intent.attempt_id,
            applied_patch: request.patch.clone(),
            custom_fields_dropped,
        }),
        "finalized" => Ok(ApplyExecution::Finalized {
            attempt_id: intent.attempt_id,
            applied_patch: request.patch.clone(),
            custom_fields_dropped,
        }),
        "failed" => Err(anyhow!(
            "Paperless apply attempt {} already failed: {}",
            intent.attempt_id,
            intent.last_error.as_deref().unwrap_or("unknown error")
        )),
        state => Err(anyhow!(
            "Paperless apply attempt {} is unexpectedly {state}",
            intent.attempt_id
        )),
    }
}

/// Transient PATCH failures an intent may retry before failing terminally. #389
pub const MAX_TRANSIENT_APPLY_RETRIES: i32 = 5;

fn is_transient_paperless_error(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<PaperlessError>()
        .is_some_and(PaperlessError::is_transient)
}

fn is_custom_fields_bad_request(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<PaperlessError>(),
        Some(PaperlessError::Client { status: 400, body })
            if body.to_ascii_lowercase().contains("custom")
    )
}

fn audit_before_for_patch(document: &PaperlessDocumentDetail, patch: &DocumentPatch) -> Value {
    let mut object = Map::new();
    if patch.content.is_some() {
        let content = document.content.as_deref().unwrap_or_default();
        object.insert(
            "content".to_owned(),
            json!({
                "sha256": hex::encode(Sha256::digest(content.as_bytes())),
                "chars": content.chars().count(),
                "redacted": true
            }),
        );
    }
    if patch.title.is_some() {
        object.insert("title".to_owned(), json!(document.title));
    }
    if patch.tags.is_some() {
        object.insert("tags".to_owned(), json!(document.tags));
    }
    if patch.correspondent.is_some() {
        object.insert("correspondent".to_owned(), json!(document.correspondent));
    }
    if patch.document_type.is_some() {
        object.insert("document_type".to_owned(), json!(document.document_type));
    }
    if patch.created.is_some() {
        object.insert("created".to_owned(), json!(document.created));
    }
    if patch.custom_fields.is_some() {
        object.insert("custom_fields".to_owned(), json!({ "present": "redacted" }));
    }
    Value::Object(object)
}

/// Key under which a review item's `suggested_patch` carries the NAMES of
/// Paperless objects (tags, correspondent) that do not exist yet. `DocumentPatch`
/// ignores the key, so every existing consumer keeps deserializing the patch.
/// The objects are created only by [`materialize_pending_new_objects`] at apply
/// time, never while a suggestion is merely reviewed or in dry-run (#404).
pub const PENDING_NEW_OBJECTS_KEY: &str = "archivist_new_objects";
/// Hard cap on new tags Archivist creates for one document per apply (#404).
pub const MAX_NEW_TAGS_PER_DOCUMENT: usize = 5;
/// Paperless-ngx names are `CharField(max_length=128)`; longer model output is
/// dropped rather than truncated so no partial garbage lands in the catalog.
pub const MAX_NEW_OBJECT_NAME_CHARS: usize = 128;

/// Not-yet-existing Paperless objects proposed by the model, kept as names
/// until a human (or the validated full-auto path) applies the suggestion.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct PendingNewObjects {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correspondent: Option<String>,
}

/// Apply-time gates for [`materialize_pending_new_objects`]; read from the
/// live runtime settings so turning a toggle off also stops pending reviews.
#[derive(Debug, Clone, Copy)]
pub struct NewObjectPolicy<'a> {
    pub allow_new_tags: bool,
    pub allow_new_correspondents: bool,
    pub workflow_tags: &'a archivist_core::WorkflowTags,
}

impl<'a> NewObjectPolicy<'a> {
    pub fn from_settings(settings: &'a archivist_core::RuntimeSettings) -> Self {
        Self {
            allow_new_tags: settings.tagging.allow_new_tags,
            allow_new_correspondents: settings.metadata.allow_new_correspondents,
            workflow_tags: &settings.workflow.tags,
        }
    }
}

fn sanitized_new_object_name(name: &str) -> Option<String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NEW_OBJECT_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return None;
    }
    Some(name.to_owned())
}

impl PendingNewObjects {
    /// Build a capped, de-duplicated set. Workflow tag names are refused so a
    /// model (or a prompt-injected document) can never smuggle a trigger or
    /// completion tag onto a document through the new-tag path.
    pub fn new(
        tags: impl IntoIterator<Item = String>,
        correspondent: Option<String>,
        workflow_tags: &archivist_core::WorkflowTags,
    ) -> Self {
        let mut seen = BTreeSet::new();
        let tags = tags
            .into_iter()
            .filter_map(|name| sanitized_new_object_name(&name))
            .filter(|name| !workflow_tags.is_workflow_tag(name))
            .filter(|name| seen.insert(name.to_lowercase()))
            .take(MAX_NEW_TAGS_PER_DOCUMENT)
            .collect();
        Self {
            tags,
            correspondent: correspondent.and_then(|name| sanitized_new_object_name(&name)),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.tags.is_empty() && self.correspondent.is_none()
    }

    /// Read (and re-sanitize, since reviewers may edit the patch) the pending
    /// objects from a review patch value. Missing or malformed → empty.
    pub fn from_patch_value(patch: &Value, workflow_tags: &archivist_core::WorkflowTags) -> Self {
        let raw = patch
            .get(PENDING_NEW_OBJECTS_KEY)
            .cloned()
            .and_then(|value| serde_json::from_value::<Self>(value).ok())
            .unwrap_or_default();
        Self::new(raw.tags, raw.correspondent, workflow_tags)
    }

    /// Attach to a review patch object (no-op when empty).
    pub fn attach_to(&self, patch: &mut Value) {
        if self.is_empty() {
            return;
        }
        if let (Some(object), Ok(value)) = (patch.as_object_mut(), serde_json::to_value(self)) {
            object.insert(PENDING_NEW_OBJECTS_KEY.to_owned(), value);
        }
    }
}

/// Create the pending objects in Paperless at apply time (#404) and wire
/// them into the patch. Returns the ids of the tags to ADD to the document;
/// callers merge them into their tag set (review applies pass them as
/// `ReviewTagOperations::additions`, so the three-way tag merge keeps every
/// concurrent Paperless change). A correspondent is only set when the patch
/// does not already choose one. Existing objects are reused case-insensitively,
/// so only genuinely missing names are created, bounded by the caps above.
pub async fn materialize_pending_new_objects(
    client: &PaperlessClient,
    pending: &PendingNewObjects,
    policy: NewObjectPolicy<'_>,
    patch: &mut DocumentPatch,
) -> Result<Vec<i32>> {
    // Re-sanitize: the caller may have built `pending` by hand.
    let pending = PendingNewObjects::new(
        pending.tags.clone(),
        pending.correspondent.clone(),
        policy.workflow_tags,
    );
    let mut tag_ids = Vec::new();
    if policy.allow_new_tags && !pending.tags.is_empty() {
        let catalog = client.list_tags().await?;
        for name in &pending.tags {
            let id = match catalog
                .iter()
                .find(|tag| archivist_core::catalog_names_equal(&tag.name, name))
            {
                Some(existing) => existing.id,
                None => client.ensure_tag(name).await?.id,
            };
            if !tag_ids.contains(&id) {
                tag_ids.push(id);
            }
        }
    } else if !pending.tags.is_empty() {
        tracing::warn!(
            count = pending.tags.len(),
            "new tags were proposed but allow_new_tags is off at apply time; not creating them"
        );
    }
    if let Some(name) = pending.correspondent.as_deref() {
        if !policy.allow_new_correspondents {
            tracing::warn!(
                "a new correspondent was proposed but allow_new_correspondents is off at apply time; not creating it"
            );
        } else if patch.correspondent.is_none() {
            let entity = client.ensure_correspondent(name).await?;
            patch.correspondent = Some(Some(entity.id));
        }
    }
    tag_ids.sort_unstable();
    Ok(tag_ids)
}
