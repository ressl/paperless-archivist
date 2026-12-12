//! Autopilot review drain: auto-applies pending review items under full_auto.

use std::time::Duration;

use anyhow::{Result, anyhow};
use archivist_apply::{
    ApplyExecution, ApplyRequest, ReviewApplyConflict, ReviewApplyPrecondition,
    ReviewTagOperations, apply_document_with_objects,
};
use archivist_config::AppConfig;
use archivist_core::{DocumentPatch, RuntimeSettings};
use archivist_db::{
    DbPool, ReviewItemRecord, claim_pending_review_for_autopilot_drain, get_runtime_settings,
    get_workflow_safety_status, is_last_active_job, list_pending_review_items_for_autopilot_drain,
    mark_claim_conflict, mark_review_auto_applied, selector_document_budget,
};
use archivist_paperless::PaperlessClient;
use serde_json::json;
use tokio::time::timeout;
use tracing::{info, warn};

use crate::apply::audit_custom_fields_dropped;
use crate::paperless::paperless_client;

/// Tick wrapper for the autopilot review drain.
///
/// Loads the latest runtime settings each invocation (the dashboard mode
/// badge reflects the live runtime mode, and so should this drain).
///
/// The outer timeout is generous (30 minutes) because each drained item
/// already has its own short Paperless-side timeout — see
/// `apply_one_autopilot_drain_review`. With v1.5.4's PER_TICK_CEILING=500
/// and ~5s per Paperless apply, a fully loaded drain runs ~40min; the cap
/// is a last-ditch liveness guard so a fully wedged Paperless host can't
/// permanently occupy this tick slot. The drain is spawned (not awaited)
/// in the main loop, so a slow drain no longer starves OCR processing.
pub(crate) async fn drain_pending_reviews_if_autopilot_tick(
    pool: &DbPool,
    config: &AppConfig,
) -> Result<()> {
    let settings = get_runtime_settings(pool).await?;
    let applied = timeout(
        Duration::from_secs(30 * 60),
        drain_pending_reviews_if_autopilot(pool, config, &settings),
    )
    .await
    .map_err(|_| anyhow!("autopilot drain tick timed out"))??;
    if applied > 0 {
        info!(
            applied,
            mode = %settings.workflow.mode,
            "autopilot review drain applied pending items"
        );
    }
    Ok(())
}

/// Decide whether the autopilot review drain should run on this tick.
///
/// Returns `Some(budget)` when the drain is allowed:
/// - `budget = None`   means "no per-tick cap" (unlimited)
/// - `budget = Some(n)` means "at most n items this tick" (n > 0)
///
/// Returns `None` when the drain must skip — mode is not `FullAuto`, dry-run
/// is on, the workflow is paused, or the safety budget is exhausted.
///
/// Kept as a pure function (no DB / IO) so it is unit-testable.
fn autopilot_drain_budget(
    settings: &RuntimeSettings,
    safety: &archivist_core::WorkflowSafetyStatus,
) -> Option<Option<i64>> {
    if !settings.workflow.mode.auto_apply_validated_suggestions() {
        return None;
    }
    if settings.workflow.dry_run {
        return None;
    }
    if safety.paused {
        return None;
    }
    let budget = selector_document_budget(safety);
    match budget {
        None => Some(None),
        Some(remaining) if remaining > 0 => Some(Some(remaining)),
        Some(_) => None,
    }
}

/// Drain pending review_items by auto-applying them when the runtime is in
/// full_auto. Complements the per-run `handle_patch_result` routing fix: if
/// items were queued under manual_review and the operator later flipped to
/// full_auto, those rows would otherwise sit in `pending` forever. The drain
/// is gated by the same safety dials the auto-selector honors (paused, dry
/// run, hourly + daily document limits).
async fn drain_pending_reviews_if_autopilot(
    pool: &DbPool,
    config: &AppConfig,
    settings: &RuntimeSettings,
) -> Result<usize> {
    let safety = get_workflow_safety_status(pool, settings).await?;
    let Some(budget) = autopilot_drain_budget(settings, &safety) else {
        return Ok(0);
    };
    // The selector counts new documents. Draining existing reviews consumes
    // no new run slots, so this is a per-tick ceiling only. Check the live
    // controls and remaining selector capacity again before each claim.
    const PER_TICK_CEILING: i64 = 500;
    let limit = match budget {
        None => PER_TICK_CEILING,
        Some(remaining) => remaining.min(PER_TICK_CEILING),
    };
    if limit <= 0 {
        return Ok(0);
    }
    let pending = list_pending_review_items_for_autopilot_drain(pool, limit).await?;
    if pending.is_empty() {
        return Ok(0);
    }
    let paperless = paperless_client(pool, config, settings).await?;

    // Hoist the tag list out of the per-item loop. The v1.3.1 drain called
    // `paperless.list_tags()` AND `paperless.ensure_tag()` (which itself
    // calls `list_tags` internally) on every iteration. With paginated
    // tag responses that's a multi-second cost per item; on a 4000-item
    // backlog the per-tick deadline ran out before more than 1-2 items
    // were applied. We snapshot tags once per drain batch, ensure all
    // workflow tags we might need, and reuse them per item. New tags
    // created during the batch are appended to the local snapshot.
    let mut tag_cache = paperless.list_tags().await?;
    let snapshot = serde_json::to_value(settings)?;

    let mut applied = 0usize;
    for review in pending {
        // A drain can run for minutes. Do not claim another document after
        // an operator has changed the archive, mode, dry-run or safety policy.
        let live = get_runtime_settings(pool).await?;
        if serde_json::to_value(&live)? != snapshot
            || autopilot_drain_budget(&live, &get_workflow_safety_status(pool, &live).await?)
                .is_none()
        {
            break;
        }
        let review_id = review.id;
        let paperless_document_id = review.paperless_document_id;
        // Per-item timeout lives INSIDE apply_one_autopilot_drain_review,
        // wrapping only the Paperless patch. Wrapping the whole call here was
        // unsafe: the row is committed `pending→approved` before the slow
        // patch runs, so an outer timeout dropped the future at an await point
        // — no `Err`, so the revert never ran and the row was stranded in
        // `approved` forever (never applied, never retried). With the timeout
        // around just the patch, a timeout becomes an `Err` and the existing
        // revert-to-pending path fires.
        let result =
            apply_one_autopilot_drain_review(pool, &paperless, settings, review, &mut tag_cache)
                .await;
        match result {
            Ok(true) => {
                applied += 1;
                info!(
                    %review_id,
                    paperless_document_id,
                    trigger = "autopilot_drain",
                    "autopilot drain applied pending review item"
                );
            }
            Ok(false) => {
                // Raced — another worker tick (or a human reviewer) claimed
                // the row first. Not an error.
            }
            Err(error) => {
                warn!(
                    %review_id,
                    paperless_document_id,
                    error = %error,
                    "autopilot drain failed to apply review item"
                );
            }
        }
    }
    Ok(applied)
}

async fn apply_one_autopilot_drain_review(
    pool: &DbPool,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
    review: ReviewItemRecord,
    tag_cache: &mut Vec<archivist_paperless::PaperlessTag>,
) -> Result<bool> {
    let Some(claimed) = claim_pending_review_for_autopilot_drain(pool, review.id).await? else {
        // Raced — the row is no longer pending.
        return Ok(false);
    };
    // Bound only the patch (the row is already claimed `approved` at this
    // point). A timeout here surfaces as `Err`, which drives the revert below
    // so the row returns to `pending` and retries on the next tick — rather
    // than being silently stranded in `approved` if the future were dropped
    // by an outer timeout. The PATCH itself rarely blocks for more than a
    // second or two; 45s gives even a sluggish or rate-limited Paperless time
    // to respond before we move on.
    let patch_result = timeout(
        Duration::from_secs(45),
        apply_autopilot_drain_patch(pool, paperless, settings, &claimed, tag_cache),
    )
    .await
    .unwrap_or_else(|_| Err(anyhow!("per-item drain patch timeout after 45s")));
    let execution = match patch_result {
        Ok(execution) => execution,
        Err(error) => {
            if let Some(conflict) = error.downcast_ref::<ReviewApplyConflict>() {
                mark_claim_conflict(
                    pool,
                    claimed.id,
                    "pending",
                    conflict.fields(),
                    "worker",
                    Some("autopilot-drain".to_owned()),
                    claimed.apply_claim_id,
                )
                .await?;
                return Err(error);
            }
            // Revert only when no prepared/in-flight/confirmed intent exists.
            // An ambiguous timeout must remain fenced until recovery performs
            // GET reconciliation; reverting it would permit a duplicate PATCH.
            archivist_db::release_review_claim(
                pool,
                claimed.id,
                claimed.apply_claim_id,
                "pending",
                None,
                None,
            )
            .await?;
            return Err(error);
        }
    };
    mark_review_auto_applied(pool, claimed.id).await?;
    archivist_db::finalize_apply_intent(pool, execution.attempt_id()).await?;
    Ok(true)
}

async fn apply_autopilot_drain_patch(
    pool: &DbPool,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
    review: &ReviewItemRecord,
    tag_cache: &mut Vec<archivist_paperless::PaperlessTag>,
) -> Result<ApplyExecution> {
    archivist_apply::ensure_review_archive(&review.baseline, paperless)?;
    let patch_value = review
        .edited_patch
        .clone()
        .unwrap_or_else(|| review.suggested_patch.clone());
    let pending_new_objects =
        archivist_apply::PendingNewObjects::from_patch_value(&patch_value, &settings.workflow.tags);
    let patch: DocumentPatch = serde_json::from_value(patch_value)?;
    // run_id is None only for review items whose run was pruned by retention;
    // those never reach the drain (retention deletes terminal runs only, and
    // a pending review keeps its run in 'waiting_review').
    let final_run_stage = if let (Some(run_id), Some(job_id)) = (review.run_id, review.job_id) {
        is_last_active_job(pool, run_id, job_id).await?
    } else {
        false
    };
    let tag_operations = if archivist_db::review_has_siblings(pool, review).await? {
        ReviewTagOperations::default()
    } else {
        archivist_apply::completion_tag_operations(
            paperless,
            tag_cache,
            &settings.workflow.tags,
            review.stage,
            final_run_stage,
        )
        .await?
    };
    let execution = apply_document_with_objects(
        pool,
        paperless,
        ApplyRequest {
            source: "autopilot_drain".to_owned(),
            source_key: format!("review:{}", review.id),
            owner_type: "worker".to_owned(),
            owner_id: "autopilot-drain".to_owned(),
            paperless_document_id: review.paperless_document_id,
            run_id: review.run_id,
            job_id: review.job_id,
            review_id: Some(review.id),
            patch,
            before: None,
            metadata: json!({
                "stage": review.stage,
                "review_id": review.id,
                "trigger": "autopilot_drain",
                "apply_claim_id": review.apply_claim_id
            }),
            review_revert_status: Some("pending".to_owned()),
            review_precondition: Some(ReviewApplyPrecondition {
                baseline: review.baseline.clone(),
                tag_operations,
            }),
            // A review apply must have exactly one preconditioned PATCH body.
            // Retrying a reduced body after a 400 would create a second write
            // without another field-level concurrency decision.
            allow_custom_fields_fallback: false,
        },
        Some((
            &pending_new_objects,
            archivist_apply::NewObjectPolicy::from_settings(settings),
        )),
    )
    .await?;
    if execution.custom_fields_dropped() {
        audit_custom_fields_dropped(
            pool,
            review.paperless_document_id,
            review.run_id,
            review.job_id,
            json!({
                "stage": review.stage,
                "review_id": review.id,
                "trigger": "autopilot_drain"
            }),
        )
        .await?;
    }
    Ok(execution)
}

#[cfg(test)]
mod tests {
    use super::*;
    use archivist_core::ProcessingMode;

    fn unrestricted_safety() -> archivist_core::WorkflowSafetyStatus {
        archivist_core::WorkflowSafetyStatus {
            paused: false,
            dry_run: false,
            hourly_document_limit: None,
            daily_document_limit: None,
            hourly_remaining: None,
            daily_remaining: None,
        }
    }

    #[test]
    fn autopilot_drain_runs_under_full_auto_with_unlimited_budget() {
        let mut settings = RuntimeSettings::default();
        settings.workflow.mode = ProcessingMode::FullAuto;
        settings.workflow.dry_run = false;
        let safety = unrestricted_safety();
        // Unlimited budget → drain is allowed and the per-tick cap is the
        // only ceiling.
        assert_eq!(autopilot_drain_budget(&settings, &safety), Some(None));
    }

    #[test]
    fn autopilot_drain_skips_when_mode_is_manual_review() {
        let mut settings = RuntimeSettings::default();
        settings.workflow.mode = ProcessingMode::ManualReview;
        let safety = unrestricted_safety();
        assert_eq!(autopilot_drain_budget(&settings, &safety), None);
    }

    #[test]
    fn autopilot_drain_skips_when_mode_is_auto_select_review() {
        let mut settings = RuntimeSettings::default();
        // AutoSelectReview enables auto-selection but still requires human
        // review — drain must not auto-apply under this mode.
        settings.workflow.mode = ProcessingMode::AutoSelectReview;
        let safety = unrestricted_safety();
        assert_eq!(autopilot_drain_budget(&settings, &safety), None);
    }

    #[test]
    fn autopilot_drain_skips_when_dry_run_is_enabled() {
        let mut settings = RuntimeSettings::default();
        settings.workflow.mode = ProcessingMode::FullAuto;
        settings.workflow.dry_run = true;
        let safety = unrestricted_safety();
        assert_eq!(autopilot_drain_budget(&settings, &safety), None);
    }

    #[test]
    fn autopilot_drain_skips_when_workflow_is_paused() {
        let mut settings = RuntimeSettings::default();
        settings.workflow.mode = ProcessingMode::FullAuto;
        let mut safety = unrestricted_safety();
        safety.paused = true;
        assert_eq!(autopilot_drain_budget(&settings, &safety), None);
    }

    #[test]
    fn autopilot_drain_skips_when_safety_budget_is_exhausted() {
        let mut settings = RuntimeSettings::default();
        settings.workflow.mode = ProcessingMode::FullAuto;
        let mut safety = unrestricted_safety();
        safety.hourly_document_limit = Some(100);
        safety.daily_document_limit = Some(1000);
        safety.hourly_remaining = Some(0);
        safety.daily_remaining = Some(500);
        assert_eq!(autopilot_drain_budget(&settings, &safety), None);
    }

    #[test]
    fn autopilot_drain_caps_at_smaller_of_hourly_or_daily() {
        let mut settings = RuntimeSettings::default();
        settings.workflow.mode = ProcessingMode::FullAuto;
        let mut safety = unrestricted_safety();
        safety.hourly_document_limit = Some(50);
        safety.daily_document_limit = Some(200);
        safety.hourly_remaining = Some(7);
        safety.daily_remaining = Some(120);
        // Drain budget is the smaller of the two remaining quotas.
        assert_eq!(autopilot_drain_budget(&settings, &safety), Some(Some(7)));
    }
}
