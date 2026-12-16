//! Consumer progress and deferred scheduling of Paperless trigger tags.
use super::*;

#[derive(Debug, Serialize)]
pub struct PaperlessTrigger {
    pub document_id: i32,
    pub modified_at: Option<Timestamp>,
    pub stages: Vec<Stage>,
    pub trigger_tag: String,
}

pub async fn trigger_cursor(
    pool: &DbPool,
    archive: &str,
    settings: &RuntimeSettings,
    tags: &[archivist_core::PaperlessTag],
) -> Result<SyncCursor> {
    let row = sqlx::query(
        "select last_cursor as cursor_at, tag_binding_hash, highest_tag_id
         from paperless_trigger_progress where archive_identity = $1",
    )
    .bind(archive)
    .fetch_optional(pool)
    .await?;
    SyncCursor::from_row(row, settings, tags)
}

/// Publish requests and advance the consumer cursor atomically. A crash
/// after commit leaves the work visible even to an empty delta scan.
pub async fn publish_trigger_scan(
    pool: &DbPool,
    archive: &str,
    started_at: Timestamp,
    requests: &[PaperlessTrigger],
    binding: &SyncCursor,
) -> Result<()> {
    let mut tx = pool.begin().await?;
    let fresh = sqlx::query(
        "insert into paperless_trigger_progress (archive_identity, last_cursor, tag_binding_hash, highest_tag_id)
         values ($1, $2, $3, $4)
         on conflict (archive_identity) do update set last_cursor = excluded.last_cursor,
            tag_binding_hash = excluded.tag_binding_hash, highest_tag_id = excluded.highest_tag_id
         where paperless_trigger_progress.last_cursor <= excluded.last_cursor",
    )
    .bind(archive)
    .bind(started_at)
    .bind(&binding.tag_binding_hash)
    .bind(binding.highest_tag_id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        > 0;
    if fresh && !requests.is_empty() {
        sqlx::query(
            r#"
            insert into paperless_pending_triggers
                (archive_identity, paperless_document_id, modified_at, stages, trigger_tag)
            select distinct on (r.document_id)
                   $1, r.document_id, r.modified_at, r.stages, r.trigger_tag
              from jsonb_to_recordset($2) as r(
                  document_id integer, modified_at timestamptz, stages jsonb, trigger_tag text)
              join document_inventory di on di.paperless_document_id = r.document_id
             where di.paperless_modified_at is null or r.modified_at >= di.paperless_modified_at
             order by r.document_id, r.modified_at desc nulls last
            on conflict (archive_identity, paperless_document_id) do update set
                modified_at = excluded.modified_at, stages = excluded.stages, trigger_tag = excluded.trigger_tag
             where paperless_pending_triggers.modified_at is null
                or excluded.modified_at >= paperless_pending_triggers.modified_at
            "#,
        )
        .bind(archive)
        .bind(serde_json::to_value(requests)?)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// A terminal run counts only for stages with actual jobs. The run's
/// declared plan can differ from its jobs after operator intervention.
fn trigger_already_handled(
    finished: Option<Timestamp>,
    modified: Option<Timestamp>,
    stages: &[Stage],
    jobs: &[String],
) -> bool {
    matches!((finished, modified), (Some(end), Some(change)) if end >= change)
        && stages.iter().all(|stage| jobs.contains(&stage.to_string()))
}

pub async fn schedule_pending_triggers(
    pool: &DbPool,
    archive: &str,
    settings: &RuntimeSettings,
) -> Result<u64> {
    let ids: Vec<i32> = sqlx::query_scalar(
        "select paperless_document_id from paperless_pending_triggers
          where archive_identity = $1 order by paperless_document_id",
    )
    .bind(archive)
    .fetch_all(pool)
    .await?;
    let mut created = 0;
    for id in ids {
        let mut tx = pool.begin().await?;
        lock_active_run_document_tx(&mut tx, id).await?;
        let live = read_runtime_settings_tx(&mut tx).await?;
        if live.workflow.paused || live.revision != settings.revision {
            tx.rollback().await?;
            break;
        }
        let Some(request) = sqlx::query(
            "select p.modified_at, p.stages, p.trigger_tag, di.current_tags
               from paperless_pending_triggers p
               left join document_inventory di on di.paperless_document_id = p.paperless_document_id
              where p.archive_identity = $1 and p.paperless_document_id = $2 for update of p",
        )
        .bind(archive)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        else {
            tx.rollback().await?;
            continue;
        };
        // A newer sync can retire a tag while an unrelated run owns the
        // document. A deferred request must not bring that tag back to life.
        let mut stages: Vec<Stage> = serde_json::from_value(request.try_get("stages")?)?;
        let names = request
            .try_get::<Option<Vec<String>>, _>("current_tags")?
            .unwrap_or_default();
        let requested = live.workflow.stages_for_paperless_tags(&names);
        stages.retain(|stage| requested.contains(stage));
        let modified: Option<Timestamp> = request.try_get("modified_at")?;
        let tag: String = request.try_get("trigger_tag")?;
        let latest = sqlx::query(concat!(
            r#"select case when pr.status in ("#,
            sql_terminal_run_statuses!(),
            r#")
                     then coalesce(pr.finished_at, pr.updated_at) end as finished,
                    array(select j.stage::text from jobs j where j.run_id = pr.id
                           and j.result->>'skip_reason' is distinct from $2) as jobs
               from pipeline_runs pr
              where pr.paperless_document_id = $1
              order by pr.created_at desc, pr.id desc limit 1"#
        ))
        .bind(id)
        .bind(STAGE_DISABLED_REASON)
        .fetch_optional(&mut *tx)
        .await?;
        let handled = if let Some(row) = latest {
            let jobs: Vec<String> = row.try_get("jobs")?;
            trigger_already_handled(row.try_get("finished")?, modified, &stages, &jobs)
        } else {
            false
        };
        if !handled && !stages.is_empty() {
            let run = prepare_run_with_jobs_on_tx(
                &mut tx,
                id,
                &stages,
                live.workflow.mode,
                &tag,
                "worker",
                Some(0),
            )
            .await?;
            if let Some(event) = run.audit_event {
                append_audit_tx(&mut tx, event).await?;
                created += 1;
            } else {
                let jobs: Vec<String> = sqlx::query_scalar(
                    "select stage from jobs where run_id = $1
                        and result->>'skip_reason' is distinct from $2",
                )
                .bind(run.run_id)
                .bind(STAGE_DISABLED_REASON)
                .fetch_all(&mut *tx)
                .await?;
                if !stages.iter().all(|stage| jobs.contains(&stage.to_string())) {
                    // Reusing an unrelated active run did not schedule this
                    // request. Keep it durable until the document is free.
                    tx.rollback().await?;
                    continue;
                }
            }
        }
        sqlx::query(
            "delete from paperless_pending_triggers where archive_identity = $1 and paperless_document_id = $2",
        ).bind(archive).bind(id).execute(&mut *tx).await?;
        tx.commit().await?;
    }
    Ok(created)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_trigger_suppression_needs_a_timestamp_and_every_requested_stage() {
        let finished = Timestamp::now();
        let before = finished - TimeDelta::seconds(30);
        let after = finished + TimeDelta::seconds(30);
        let jobs = vec!["metadata".to_owned()];
        let handled = |end, changed, stage| trigger_already_handled(end, changed, &[stage], &jobs);
        assert!(handled(Some(finished), Some(before), Stage::Metadata));
        assert!(handled(Some(finished), Some(finished), Stage::Metadata));
        assert!(!handled(Some(finished), Some(after), Stage::Metadata));
        assert!(!handled(Some(finished), Some(before), Stage::Ocr));
        assert!(!handled(None, Some(before), Stage::Metadata));
        assert!(!handled(Some(finished), None, Stage::Metadata));
    }
}
