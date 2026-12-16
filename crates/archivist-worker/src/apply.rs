//! Paperless patch application: workflow tags, trigger retirement, tag strategies
//! and the audit payloads that accompany a patch.

use anyhow::Result;
use archivist_apply::{
    ApplyExecution, ApplyRequest, ReviewApplyPrecondition, apply_document_with_objects,
    review_apply_baseline_for_archive,
};
use archivist_core::{AuditEventInput, DocumentPatch, OldTagStrategy, RuntimeSettings, Stage};
use archivist_db::{DbPool, JobRecord, append_audit, complete_job, create_review_item};
use archivist_paperless::{PaperlessClient, PaperlessDocumentDetail, document_date_equals};
use serde_json::json;
use tracing::warn;
use uuid::Uuid;

use crate::hash_text;
use archivist_apply::ensure_tag_cached;

/// Tag set a validated suggestion produces under the configured
/// `old_tag_strategy` (#411). `protected` holds ids that no strategy may
/// remove (workflow tags, include/exclude rule tags, ids unknown to the local
/// mirror); `ai_managed` holds ids Archivist added in earlier applies.
///
/// * `keep_existing`      — current ∪ selected
/// * `replace_ai_managed` — (current − unprotected AI-managed) ∪ selected
/// * `remove_all_business`— (current ∩ protected) ∪ selected
fn merge_tags_for_strategy(
    strategy: &OldTagStrategy,
    current: &[i32],
    selected: &[i32],
    protected: &std::collections::HashSet<i32>,
    ai_managed: &std::collections::HashSet<i32>,
) -> Vec<i32> {
    let mut tags: Vec<i32> = current
        .iter()
        .copied()
        .filter(|id| match strategy {
            OldTagStrategy::KeepExisting => true,
            OldTagStrategy::ReplaceAiManaged => protected.contains(id) || !ai_managed.contains(id),
            OldTagStrategy::RemoveAllBusiness => protected.contains(id),
        })
        .collect();
    tags.extend(selected.iter().copied());
    tags.sort_unstable();
    tags.dedup();
    tags
}

/// Look up what `merge_tags_for_strategy` needs for this document and merge.
/// `keep_existing` needs no lookups.
pub(crate) async fn tags_for_old_tag_strategy(
    pool: &DbPool,
    settings: &RuntimeSettings,
    document: &PaperlessDocumentDetail,
    selected: &[i32],
) -> Result<Vec<i32>> {
    let strategy = &settings.tagging.old_tag_strategy;
    if matches!(strategy, OldTagStrategy::KeepExisting) {
        return Ok(merge_tags_for_strategy(
            strategy,
            &document.tags,
            selected,
            &std::collections::HashSet::new(),
            &std::collections::HashSet::new(),
        ));
    }
    let catalog = archivist_db::tag_catalog_entries_for_ids(pool, &document.tags).await?;
    let rules = &settings.workflow.rules;
    let is_rule_tag = |name: &str| {
        rules
            .include_tags
            .iter()
            .chain(rules.exclude_tags.iter())
            .any(|rule| archivist_core::catalog_names_equal(rule.trim(), name.trim()))
    };
    let protected: std::collections::HashSet<i32> = document
        .tags
        .iter()
        .copied()
        .filter(|id| {
            catalog
                .iter()
                .find(|(tag_id, _, _)| tag_id == id)
                .is_none_or(|(_, name, is_workflow)| {
                    *is_workflow
                        || settings.workflow.tags.is_workflow_tag(name)
                        || is_rule_tag(name)
                })
        })
        .collect();
    let ai_managed: std::collections::HashSet<i32> =
        if matches!(strategy, OldTagStrategy::ReplaceAiManaged) {
            archivist_db::ai_managed_tag_ids_for_document(pool, document.id)
                .await?
                .into_iter()
                .collect()
        } else {
            std::collections::HashSet::new()
        };
    Ok(merge_tags_for_strategy(
        strategy,
        &document.tags,
        selected,
        &protected,
        &ai_managed,
    ))
}

/// A long model call can outlive an operator's mode change. A review job
/// stays a review, and a job started in full auto may now need a human too.
pub(crate) async fn auto_apply_permitted(
    pool: &DbPool,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
    job: &JobRecord,
) -> Result<bool> {
    if settings.workflow.dry_run || !settings.workflow.mode.auto_apply_validated_suggestions() {
        return Ok(false);
    }
    let live = archivist_db::get_runtime_settings(pool).await?;
    match archivist_db::check_automatic_write(
        &live,
        &paperless.archive_identity(),
        archivist_db::AutomaticWrite::for_job(job),
    ) {
        Ok(()) => Ok(true),
        Err(error) if error.is::<archivist_db::AutomaticWriteDisabled>() => Ok(false),
        Err(error) => Err(error),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_patch_result(
    pool: &DbPool,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
    job: &JobRecord,
    document: &PaperlessDocumentDetail,
    patch: DocumentPatch,
    warnings: Vec<String>,
    review_metadata: Option<serde_json::Value>,
    lease_owner: &str,
) -> Result<()> {
    if !auto_apply_permitted(pool, paperless, settings, job).await?
        || apply_patch_with_workflow_tags(
            pool,
            paperless,
            settings,
            job,
            document,
            patch.clone(),
            &archivist_apply::PendingNewObjects::default(),
            lease_owner,
        )
        .await?
        .is_none()
    {
        let dry_run = settings.workflow.mode.auto_apply_validated_suggestions()
            && (settings.workflow.dry_run
                || archivist_db::get_runtime_settings(pool)
                    .await?
                    .workflow
                    .dry_run);
        let baseline = review_apply_baseline_for_archive(document, paperless);
        let mut review_patch = serde_json::to_value(patch)?;
        if let Some(metadata) = review_metadata
            && let Some(object) = review_patch.as_object_mut()
        {
            object.insert("standard_metadata".to_owned(), metadata);
        }
        let mut review_warnings = warnings;
        if dry_run {
            review_warnings.push(
                "Dry-run is enabled: validated patch was evaluated but not auto-applied."
                    .to_owned(),
            );
        }
        let Some(review_id) = create_review_item(
            pool,
            job,
            review_patch,
            json!(review_warnings),
            baseline,
            lease_owner,
        )
        .await?
        else {
            warn!(
                job_id = %job.id,
                document_id = job.paperless_document_id,
                "lease lost before review creation; another worker owns this job — skipping"
            );
            return Ok(());
        };
        if dry_run {
            append_audit(
                pool,
                AuditEventInput {
                    event_type: "workflow.dry_run_review_created".to_owned(),
                    actor_type: "worker".to_owned(),
                    actor_id: None,
                    run_id: Some(job.run_id),
                    job_id: Some(job.id),
                    paperless_document_id: Some(job.paperless_document_id),
                    before: None,
                    after: Some(json!({ "review_id": review_id, "stage": job.stage })),
                    metadata: Some(json!({ "mode": job.mode })),
                    outcome: "success".to_owned(),
                    error_message: None,
                    source_ip: None,
                    user_agent: None,
                },
            )
            .await?;
        }
        return Ok(());
    }
    if !complete_job(
        pool,
        job,
        lease_owner,
        json!({ "applied": true, "warnings": warnings }),
    )
    .await?
    {
        warn!(
            job_id = %job.id,
            document_id = job.paperless_document_id,
            "lease lost before completion; another worker owns this job — skipping"
        );
    }
    Ok(())
}

/// Which workflow tags a terminal outcome that wrote no business patch must
/// remove and add (#400). A permanent failure aborts the whole run, so every
/// trigger goes and the failure markers are set; a skip retires only the
/// triggers of this stage, plus `trigger_process` once the workflow is complete.
fn terminal_trigger_tag_plan(
    tags: &archivist_core::WorkflowTags,
    stage: Stage,
    workflow_complete: bool,
    failed: bool,
) -> (Vec<&str>, Vec<&str>) {
    if failed {
        return (
            tags.all_trigger_tags(),
            vec![tags.failed.as_str(), tags.failed_tag_for_stage(stage)],
        );
    }
    let mut removals = tags.trigger_tags_requesting_stage(stage);
    if workflow_complete {
        removals.push(tags.trigger_process.as_str());
    }
    (removals, Vec::new())
}

/// Deliver only committed transitions. A lost job lease never enqueues a
/// request. Interrupted deliveries remain eligible for an idempotent retry.
pub(crate) async fn deliver_workflow_tags(
    pool: &DbPool,
    config: &archivist_config::AppConfig,
) -> Result<()> {
    let settings = archivist_db::get_runtime_settings(pool).await?;
    if settings.workflow.dry_run {
        return Ok(());
    }
    let archive =
        archivist_core::paperless_archive_identity(settings.paperless.active_connection().0)
            .map_err(anyhow::Error::msg)?;
    let Some(mut update) = archivist_db::claim_workflow_tag_update(pool, &archive).await? else {
        return Ok(());
    };
    let paperless = crate::paperless::paperless_client(pool, config, &settings).await?;
    let mut catalog = paperless.list_tags().await?;
    for index in 0..50 {
        if index > 0 {
            let live = archivist_db::get_runtime_settings(pool).await?;
            if serde_json::to_value(&live)? != serde_json::to_value(&settings)? {
                break;
            }
            let Some(next) = archivist_db::claim_workflow_tag_update(pool, &archive).await? else {
                break;
            };
            update = next;
        }
        let tags = &settings.workflow.tags;
        let operations = if update.outcome == "completed" {
            archivist_apply::completion_tag_operations(
                pool,
                &paperless,
                &mut catalog,
                &settings.workflow,
                update.stage,
                update.final_stage.then_some(update.job_id),
            )
            .await?
        } else {
            let complete = update.outcome != "failed"
                && update.final_stage
                && archivist_db::job_completes_workflow(
                    pool,
                    update.job_id,
                    &settings.workflow.enabled_stages,
                )
                .await?;
            let (remove, add) =
                terminal_trigger_tag_plan(tags, update.stage, complete, update.outcome == "failed");
            let removals = catalog
                .iter()
                .filter(|tag| {
                    remove
                        .iter()
                        .any(|name| archivist_core::catalog_names_equal(&tag.name, name))
                })
                .map(|tag| tag.id)
                .collect();
            let mut additions = Vec::new();
            for name in add.into_iter().filter(|name| !name.trim().is_empty()) {
                additions.push(ensure_tag_cached(&paperless, &mut catalog, name).await?.id);
            }
            archivist_apply::ReviewTagOperations {
                additions,
                removals,
            }
        };
        match archivist_apply::update_document_tags(
            pool,
            &paperless,
            update.document_id,
            &operations.additions,
            &operations.removals,
        )
        .await
        {
            Ok(()) => archivist_db::acknowledge_workflow_tag_update(pool, &update).await?,
            Err(error) => warn!(job_id = %update.job_id, %error, "workflow tag delivery deferred"),
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn apply_patch_with_workflow_tags(
    pool: &DbPool,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
    job: &JobRecord,
    document: &PaperlessDocumentDetail,
    mut patch: DocumentPatch,
    pending: &archivist_apply::PendingNewObjects,
    lease_owner: &str,
) -> Result<Option<ApplyExecution>> {
    let source_key = format!("job:{}", job.id);
    let mut catalog = paperless.list_tags().await?;
    let tag_operations = archivist_apply::completion_tag_operations(
        pool,
        paperless,
        &mut catalog,
        &settings.workflow,
        job.stage,
        Some(job.id),
    )
    .await?;
    prune_unchanged_patch_fields(&mut patch, document);
    let before_value = audit_before_for_patch(document, &patch);
    let execution = match apply_document_with_objects(
        pool,
        paperless,
        ApplyRequest {
            source: "worker_auto".to_owned(),
            source_key,
            owner_type: "worker".to_owned(),
            owner_id: lease_owner.to_owned(),
            paperless_document_id: job.paperless_document_id,
            run_id: Some(job.run_id),
            job_id: Some(job.id),
            review_id: None,
            patch,
            before: Some(before_value),
            metadata: json!({ "stage": job.stage, "workflow_managed": job.payload["workflow_managed"] == true }),
            review_revert_status: None,
            review_precondition: Some(ReviewApplyPrecondition {
                baseline: review_apply_baseline_for_archive(document, paperless),
                tag_operations,
            }),
            allow_custom_fields_fallback: true,
        },
        Some((
            pending,
            archivist_apply::NewObjectPolicy::from_settings(settings),
        )),
    )
    .await
    {
        Ok(execution) => execution,
        // The policy changed during a Paperless read. Keep the unmodified
        // proposal and its baseline for the normal review path.
        Err(error) if error.is::<archivist_db::AutomaticWriteDisabled>() => return Ok(None),
        Err(error) => return Err(error),
    };
    if execution.custom_fields_dropped() {
        audit_custom_fields_dropped(
            pool,
            job.paperless_document_id,
            Some(job.run_id),
            Some(job.id),
            json!({ "stage": job.stage }),
        )
        .await?;
    }
    Ok(Some(execution))
}

/// Keep the existing operator-visible marker when the shared durable executor
/// had to prepare a second, reduced intent after Paperless rejected custom
/// fields. The failed and successful HTTP attempts themselves are audited by
/// the intent state transitions.
pub(crate) async fn audit_custom_fields_dropped(
    pool: &DbPool,
    document_id: i32,
    run_id: Option<Uuid>,
    job_id: Option<Uuid>,
    extra_metadata: serde_json::Value,
) -> Result<()> {
    let mut metadata = extra_metadata;
    if let Some(object) = metadata.as_object_mut() {
        object.insert(
            "custom_fields_dropped".to_owned(),
            serde_json::Value::Bool(true),
        );
        object.insert(
            "reason".to_owned(),
            serde_json::Value::String(
                "Paperless rejected custom_fields with a 400; patch reapplied without them"
                    .to_owned(),
            ),
        );
    }
    append_audit(
        pool,
        AuditEventInput {
            event_type: "document.custom_fields_dropped".to_owned(),
            actor_type: "worker".to_owned(),
            actor_id: None,
            run_id,
            job_id,
            paperless_document_id: Some(document_id),
            before: None,
            after: None,
            metadata: Some(metadata),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    Ok(())
}

fn prune_unchanged_patch_fields(patch: &mut DocumentPatch, document: &PaperlessDocumentDetail) {
    if patch.content.as_deref() == document.content.as_deref() {
        patch.content = None;
    }
    if patch.title == document.title {
        patch.title = None;
    }
    if patch
        .tags
        .as_ref()
        .is_some_and(|tags| same_i32_set(tags, &document.tags))
    {
        patch.tags = None;
    }
    if patch
        .correspondent
        .as_ref()
        .is_some_and(|value| *value == document.correspondent)
    {
        patch.correspondent = None;
    }
    if patch
        .document_type
        .as_ref()
        .is_some_and(|value| *value == document.document_type)
    {
        patch.document_type = None;
    }
    if patch
        .created
        .as_deref()
        .is_some_and(|value| document_date_equals(document.created.as_deref(), value))
    {
        patch.created = None;
    }
}

fn same_i32_set(left: &[i32], right: &[i32]) -> bool {
    let mut left = left.to_vec();
    let mut right = right.to_vec();
    left.sort_unstable();
    left.dedup();
    right.sort_unstable();
    right.dedup();
    left == right
}

fn audit_before_for_patch(
    document: &PaperlessDocumentDetail,
    patch: &DocumentPatch,
) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    if patch.content.is_some() {
        object.insert(
            "content".to_owned(),
            audit_text_metadata(document.content.as_deref().unwrap_or_default()),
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
    serde_json::Value::Object(object)
}

#[cfg(test)]
fn audit_patch_payload(patch: &DocumentPatch) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    if let Some(content) = &patch.content {
        object.insert("content".to_owned(), audit_text_metadata(content));
    }
    if let Some(title) = &patch.title {
        object.insert("title".to_owned(), json!(title));
    }
    if let Some(tags) = &patch.tags {
        object.insert("tags".to_owned(), json!(tags));
    }
    if let Some(correspondent) = &patch.correspondent {
        object.insert("correspondent".to_owned(), json!(correspondent));
    }
    if let Some(document_type) = &patch.document_type {
        object.insert("document_type".to_owned(), json!(document_type));
    }
    if let Some(created) = &patch.created {
        object.insert("created".to_owned(), json!(created));
    }
    if let Some(custom_fields) = &patch.custom_fields {
        object.insert(
            "custom_fields".to_owned(),
            json!({
                "sha256": hash_text(&custom_fields.to_string()),
                "redacted": true
            }),
        );
    }
    serde_json::Value::Object(object)
}

fn audit_text_metadata(value: &str) -> serde_json::Value {
    json!({
        "sha256": hash_text(value),
        "chars": value.chars().count(),
        "redacted": true
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    use crate::test_support::vision_test_job;
    use archivist_db::failure_is_terminal;

    fn document_detail() -> PaperlessDocumentDetail {
        PaperlessDocumentDetail {
            id: 42,
            title: Some("Existing title".to_owned()),
            created: Some("2026-03-14".to_owned()),
            modified: Some("2026-03-15T10:00:00Z".to_owned()),
            content: Some("private OCR text".to_owned()),
            tags: vec![1, 2],
            correspondent: Some(7),
            document_type: Some(9),
            custom_fields: serde_json::Value::Null,
            original_file_name: Some("document.pdf".to_owned()),
        }
    }

    #[tokio::test]
    #[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
    async fn ocr_switch_during_inference_retains_the_proposal_for_review() {
        use archivist_core::ProcessingMode;
        use sqlx::Executor;
        let Ok(url) = std::env::var("DATABASE_URL") else {
            return;
        };
        let pool = archivist_db::connect(&url, 3).await.unwrap();
        archivist_db::migrate(&pool).await.unwrap();
        let mut started = RuntimeSettings::default();
        started.workflow.mode = ProcessingMode::FullAuto;
        started.paperless.base_url = "http://127.0.0.1:1".into();
        let paperless = PaperlessClient::new(
            &started.paperless.base_url,
            secrecy::SecretString::from("test".to_owned()),
            1,
        )
        .unwrap();
        let document = document_detail();
        for (mode, dry_run, disable_ocr) in [
            (ProcessingMode::ManualReview, false, false),
            (ProcessingMode::FullAuto, true, false),
            (ProcessingMode::FullAuto, false, true),
        ] {
            pool.execute(
                "truncate document_inventory, pipeline_runs, jobs, review_items,
                          audit_events restart identity cascade",
            )
            .await
            .unwrap();
            archivist_db::create_run_with_jobs(
                &pool,
                document.id,
                &[Stage::Ocr],
                ProcessingMode::FullAuto,
                "manual",
                if disable_ocr { "webhook" } else { "test" },
            )
            .await
            .unwrap();
            let job = archivist_db::claim_jobs(&pool, 1, "worker", 300)
                .await
                .unwrap()
                .pop()
                .unwrap();
            let mut live = started.clone();
            live.workflow.mode = mode;
            live.workflow.dry_run = dry_run;
            if disable_ocr {
                live.workflow.enabled_stages = vec![Stage::Metadata];
                assert_eq!(job.payload["workflow_managed"], true);
            }
            sqlx::query(
                "insert into settings (key, value) values ('runtime', $1)
                         on conflict (key) do update set value = excluded.value",
            )
            .bind(json!(live))
            .execute(&pool)
            .await
            .unwrap();
            let patch = serde_json::from_value(json!({"content": "New OCR proposal"})).unwrap();
            handle_patch_result(
                &pool,
                &paperless,
                &started,
                &job,
                &document,
                patch,
                vec![],
                None,
                "worker",
            )
            .await
            .expect("the switch must not need a Paperless request");
            let pending = archivist_db::list_reviews(&pool, Some("pending"), 10)
                .await
                .unwrap();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].suggested_patch["content"], "New OCR proposal");
            assert_eq!(
                pending[0].validation_warnings.as_array().unwrap().len(),
                usize::from(dry_run)
            );
            let status: String = sqlx::query_scalar("select status from jobs where id = $1")
                .bind(job.id)
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(status, "waiting_review");
        }
        pool.execute("delete from settings where key = 'runtime'")
            .await
            .unwrap();
    }

    #[test]
    fn unchanged_standard_metadata_is_pruned_before_patch() {
        let document = document_detail();
        let mut patch = DocumentPatch {
            content: None,
            title: Some("Existing title".to_owned()),
            tags: Some(vec![2, 1]),
            correspondent: Some(Some(7)),
            document_type: Some(Some(9)),
            created: Some("2026-03-14".to_owned()),
            custom_fields: None,
        };

        prune_unchanged_patch_fields(&mut patch, &document);

        assert!(patch.is_empty());
    }

    #[test]
    fn audit_payload_redacts_content_and_custom_fields() {
        let patch = DocumentPatch {
            content: Some("private OCR text".to_owned()),
            title: Some("New title".to_owned()),
            tags: Some(vec![1, 2, 3]),
            correspondent: Some(Some(7)),
            document_type: None,
            created: Some("2026-03-14".to_owned()),
            custom_fields: Some(json!([{ "field": 1, "value": "private value" }])),
        };

        let audit = audit_patch_payload(&patch);
        assert_eq!(audit["content"]["redacted"], Value::Bool(true));
        assert_eq!(audit["content"]["chars"], Value::from(16));
        assert!(audit["content"].get("sha256").is_some());
        assert_eq!(audit["custom_fields"]["redacted"], Value::Bool(true));
        assert!(!audit.to_string().contains("private OCR text"));
        assert!(!audit.to_string().contains("private value"));
    }

    // ---- #411: old_tag_strategy semantics ----
    // Fixture: 1 = user tag "Inbox" (protected by an include/exclude rule),
    // 2 = workflow tag "archivist-ocr", 3 = earlier AI-added business tag,
    // 4 = user-added business tag, 5 = newly selected AI tag.
    fn strategy_fixture() -> (Vec<i32>, Vec<i32>, HashSetI32, HashSetI32) {
        (
            vec![1, 2, 3, 4],
            vec![5],
            [1, 2].into_iter().collect(),
            [3].into_iter().collect(),
        )
    }
    type HashSetI32 = std::collections::HashSet<i32>;

    #[test]
    fn keep_existing_strategy_only_adds() {
        let (current, selected, protected, ai) = strategy_fixture();
        assert_eq!(
            merge_tags_for_strategy(
                &OldTagStrategy::KeepExisting,
                &current,
                &selected,
                &protected,
                &ai
            ),
            vec![1, 2, 3, 4, 5]
        );
    }

    #[test]
    fn replace_ai_managed_strategy_drops_only_earlier_ai_tags() {
        let (current, selected, protected, ai) = strategy_fixture();
        assert_eq!(
            merge_tags_for_strategy(
                &OldTagStrategy::ReplaceAiManaged,
                &current,
                &selected,
                &protected,
                &ai
            ),
            vec![1, 2, 4, 5]
        );
        // A protected tag is kept even if Archivist once added it.
        let ai_including_workflow: HashSetI32 = [2, 3].into_iter().collect();
        assert_eq!(
            merge_tags_for_strategy(
                &OldTagStrategy::ReplaceAiManaged,
                &current,
                &selected,
                &protected,
                &ai_including_workflow
            ),
            vec![1, 2, 4, 5]
        );
        // Re-selecting an AI tag keeps it.
        assert_eq!(
            merge_tags_for_strategy(
                &OldTagStrategy::ReplaceAiManaged,
                &current,
                &[3],
                &protected,
                &ai
            ),
            vec![1, 2, 3, 4]
        );
    }

    #[test]
    fn remove_all_business_strategy_keeps_workflow_and_rule_tags() {
        let (current, selected, protected, ai) = strategy_fixture();
        assert_eq!(
            merge_tags_for_strategy(
                &OldTagStrategy::RemoveAllBusiness,
                &current,
                &selected,
                &protected,
                &ai
            ),
            vec![1, 2, 5]
        );
    }

    // ---- #400: terminal outcomes retire trigger tags ----

    #[test]
    fn terminal_skip_retires_stage_triggers_and_process_only_when_final() {
        let tags = archivist_core::WorkflowTags::default();
        let (remove, add) = terminal_trigger_tag_plan(&tags, Stage::Metadata, false, false);
        assert!(add.is_empty());
        assert!(remove.contains(&"ai-title"));
        assert!(!remove.contains(&"ai-process"));
        let (remove, _) = terminal_trigger_tag_plan(&tags, Stage::Metadata, true, false);
        assert!(remove.contains(&"ai-process"));
        assert!(remove.contains(&"ai-tags"));
        assert!(!remove.contains(&"ai-ocr"));
    }

    #[test]
    fn terminal_failure_retires_every_trigger_and_marks_failure() {
        let tags = archivist_core::WorkflowTags::default();
        let (remove, add) = terminal_trigger_tag_plan(&tags, Stage::Ocr, false, true);
        assert_eq!(remove, tags.all_trigger_tags());
        assert_eq!(add, vec!["ai-failed", "ai-failed-ocr"]);
    }

    #[test]
    fn failure_is_terminal_mirrors_fail_job_retry_budget() {
        let mut job = vision_test_job();
        job.max_attempts = 3;
        job.attempts = 1;
        assert!(!failure_is_terminal(&job, true, None));
        assert!(failure_is_terminal(&job, false, None));
        job.attempts = 3;
        assert!(failure_is_terminal(&job, true, None));
        // A higher infrastructure ceiling keeps it retryable (#305).
        assert!(!failure_is_terminal(&job, true, Some(10)));
        // A ceiling never lowers the budget.
        job.attempts = 2;
        assert!(!failure_is_terminal(&job, true, Some(1)));
    }
}
