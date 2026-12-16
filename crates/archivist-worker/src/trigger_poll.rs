//! Paperless trigger-tag polling and the auto-selector.

use std::collections::HashMap;

use anyhow::Result;
use archivist_config::AppConfig;
use archivist_core::AuditEventInput;
use archivist_db::{
    DbPool, PaperlessTrigger, append_audit, get_runtime_settings, get_workflow_safety_status,
    increment_metric_counter, queue_auto_selection, selector_document_budget,
};
use archivist_paperless::PaperlessTag;
use serde_json::json;
use tracing::info;

use crate::paperless::paperless_client;
use crate::sync::sync_metadata;

pub(crate) async fn poll_paperless_triggers(pool: &DbPool, config: &AppConfig) -> Result<()> {
    let settings = get_runtime_settings(pool).await?;
    if settings.workflow.paused {
        append_audit(
            pool,
            AuditEventInput {
                event_type: "workflow.selector_skipped".to_owned(),
                actor_type: "worker".to_owned(),
                actor_id: None,
                run_id: None,
                job_id: None,
                paperless_document_id: None,
                before: None,
                after: None,
                metadata: Some(json!({ "reason": "paused", "mode": settings.workflow.mode })),
                outcome: "success".to_owned(),
                error_message: None,
                source_ip: None,
                user_agent: None,
            },
        )
        .await?;
        info!("trigger polling skipped because workflow is paused");
        return Ok(());
    }
    let paperless = paperless_client(pool, config, &settings).await?;
    let Some(snapshot) = sync_metadata(pool, &paperless, &settings).await? else {
        info!("another sync or settings update superseded this trigger scan");
        return Ok(());
    };

    let tags_by_id: HashMap<i32, &PaperlessTag> =
        snapshot.tags.iter().map(|tag| (tag.id, tag)).collect();
    let mut requests = Vec::new();
    for document in snapshot.documents {
        let tag_names = document
            .tags
            .iter()
            .filter_map(|id| tags_by_id.get(id))
            .map(|tag| tag.name.clone())
            .collect::<Vec<_>>();
        let stages = settings.workflow.stages_for_paperless_tags(&tag_names);
        if stages.is_empty() {
            continue;
        }
        let process = &settings.workflow.tags.trigger_process;
        let trigger_tag = if tag_names
            .iter()
            .any(|tag| archivist_core::catalog_names_equal(tag, process))
        {
            process.clone()
        } else {
            "paperless-trigger".to_owned()
        };
        requests.push(PaperlessTrigger {
            document_id: document.id,
            modified_at: archivist_db::parse_paperless_modified_at(document.modified.as_deref()),
            stages,
            trigger_tag,
        });
    }
    let live = get_runtime_settings(pool).await?;
    if live.revision != settings.revision || live.workflow.paused {
        return Ok(());
    }
    archivist_db::publish_trigger_scan(
        pool,
        &snapshot.archive,
        snapshot.started_at,
        &requests,
        &snapshot.binding,
    )
    .await?;
    let created =
        archivist_db::schedule_pending_triggers(pool, &snapshot.archive, &settings).await?;
    info!(
        trigger_matches = requests.len(),
        created, "trigger polling inspected Paperless documents"
    );
    if settings.workflow.mode.auto_select_documents() {
        let safety = get_workflow_safety_status(pool, &settings).await?;
        let document_budget = selector_document_budget(&safety);
        if document_budget.is_some_and(|remaining| remaining <= 0) {
            append_audit(
                pool,
                AuditEventInput {
                    event_type: "workflow.selector_limit_reached".to_owned(),
                    actor_type: "worker".to_owned(),
                    actor_id: None,
                    run_id: None,
                    job_id: None,
                    paperless_document_id: None,
                    before: None,
                    after: None,
                    metadata: Some(json!({
                        "hourly_document_limit": safety.hourly_document_limit,
                        "daily_document_limit": safety.daily_document_limit,
                        "hourly_remaining": safety.hourly_remaining,
                        "daily_remaining": safety.daily_remaining
                    })),
                    outcome: "success".to_owned(),
                    error_message: None,
                    source_ip: None,
                    user_agent: None,
                },
            )
            .await?;
            info!("auto-selector skipped because document limit is exhausted");
            return Ok(());
        }
        let auto_selected = queue_auto_selection(pool, &settings, document_budget).await?;
        append_audit(
            pool,
            AuditEventInput {
                event_type: "workflow.selector_ran".to_owned(),
                actor_type: "worker".to_owned(),
                actor_id: None,
                run_id: None,
                job_id: None,
                paperless_document_id: None,
                before: None,
                after: Some(json!({ "queued": auto_selected })),
                metadata: Some(json!({
                    "mode": settings.workflow.mode,
                    "dry_run": settings.workflow.dry_run,
                    "hourly_remaining": safety.hourly_remaining,
                    "daily_remaining": safety.daily_remaining
                })),
                outcome: "success".to_owned(),
                error_message: None,
                source_ip: None,
                user_agent: None,
            },
        )
        .await?;
        increment_metric_counter(pool, "selector_runs_total", 1).await?;
        increment_metric_counter(pool, "selector_documents_queued_total", auto_selected).await?;
        info!(
            auto_selected,
            mode = %settings.workflow.mode,
            "auto-selector queued missing document stages"
        );
    }
    Ok(())
}
