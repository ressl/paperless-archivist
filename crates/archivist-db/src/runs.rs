//! Pipeline run creation, missing-stage queueing, completion tags and metadata run inspection.

use super::*;

/// Computes the cross-run job priority for an auto-selected document.
///
/// Newer Paperless document ids win (smaller priority value). Saturating math keeps the
/// result in `[1, 1_000_000]` so even synthetic doc ids beyond a million never collide with
/// the manual-trigger priority of 0.
pub fn age_derived_priority(paperless_document_id: i32) -> i64 {
    1_000_000_i64
        .saturating_sub(paperless_document_id as i64)
        .max(1)
}

pub async fn create_run_with_jobs(
    pool: &DbPool,
    paperless_document_id: i32,
    stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
) -> Result<Uuid> {
    create_run_with_jobs_with_priority(
        pool,
        paperless_document_id,
        stages,
        mode,
        trigger_tag,
        actor,
        None,
    )
    .await
}

/// Variant of [`create_run_with_jobs`] that lets callers stamp an explicit cross-run priority on
/// every job. `None` falls back to the age-derived priority (newer doc -> claimed first).
///
/// Manual triggers should pass `Some(0)`; auto-selector / delta-sync paths should pass `None`
/// (or [`age_derived_priority`]). Job payload carries TWO priority values:
///
///   * `priority`        — cross-run ordering (smaller wins)
///   * `stage_priority`  — within-run stage ordering (smaller wins)
///
/// Splitting them in v1.4.0 lets the age-derived value live in `priority` without breaking the
/// existing claim_jobs subquery that enforces stage ordering via the second column.
pub async fn create_run_with_jobs_with_priority(
    pool: &DbPool,
    paperless_document_id: i32,
    stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
    priority: Option<i64>,
) -> Result<Uuid> {
    Ok(create_run_with_disposition(
        pool,
        paperless_document_id,
        stages,
        mode,
        trigger_tag,
        actor,
        priority,
    )
    .await?
    .0)
}

/// Return the run id and whether this call actually scheduled new work.
pub async fn create_run_with_disposition(
    pool: &DbPool,
    paperless_document_id: i32,
    stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
    priority: Option<i64>,
) -> Result<(Uuid, bool)> {
    let mut tx = pool.begin().await?;
    let prepared = prepare_run_with_jobs_on_tx(
        &mut tx,
        paperless_document_id,
        stages,
        mode,
        trigger_tag,
        actor,
        priority,
    )
    .await?;
    let created = prepared.audit_event.is_some();
    if let Some(event) = prepared.audit_event {
        append_audit_tx(&mut tx, event).await?;
    }
    tx.commit().await?;
    Ok((prepared.run_id, created))
}

/// Bulk re-run: create one run (with the given stages) per document, committed in bounded
/// chunks of [`CREATE_RUNS_CHUNK_SIZE`] documents.
///
/// Used by the `/api/batches/rerun` endpoint so operators can re-trigger a hand-picked set of
/// "succeeded-but-wrong" documents in one shot instead of one trigger at a time. The active-run
/// guard inside [`prepare_run_with_jobs_on_tx`] still applies per document, so ids that already
/// have an in-flight run are silently reused (no duplicate run). Returns the number of documents
/// processed (the de-duplicated input set; each contributes exactly one run, new or reused).
pub async fn create_runs_for_documents(
    pool: &DbPool,
    document_ids: &[i32],
    stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
    priority: Option<i64>,
) -> Result<i64> {
    let (created, reused) = create_runs_counted(
        pool,
        document_ids,
        stages,
        mode,
        trigger_tag,
        actor,
        priority,
    )
    .await?;
    Ok(created + reused)
}

/// Counts newly scheduled documents separately from pre-existing active runs.
pub async fn create_runs_counted(
    pool: &DbPool,
    document_ids: &[i32],
    stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
    priority: Option<i64>,
) -> Result<(i64, i64)> {
    if document_ids.is_empty() {
        return Ok((0, 0));
    }
    let mut document_ids = document_ids.to_vec();
    document_ids.sort_unstable();
    document_ids.dedup();

    let mut created = 0;
    // One transaction per bounded chunk: each document holds a transaction
    // scoped advisory lock until commit, so a "rerun all failed" over
    // thousands of documents in one transaction overflowed the shared lock
    // table ("out of shared memory") and blocked the worker's per-document
    // locks for the whole batch. Chunks stay in ascending ID order, so the
    // canonical lock order below is preserved across chunks. A failure keeps
    // the chunks committed before it (each document is idempotent through the
    // active-run guard, so a retry does not duplicate runs). #390
    for chunk in document_ids.chunks(CREATE_RUNS_CHUNK_SIZE) {
        // Amortise one transaction across the chunk instead of a begin+commit per document.
        let mut tx = pool.begin().await?;
        // Acquire every document lock before the first audit append. Audit chaining
        // also uses a transaction-scoped advisory lock, so taking all document
        // locks first gives every batch the same deadlock-free lock order.
        lock_active_run_documents_tx(&mut tx, chunk).await?;
        let mut audit_events = Vec::new();
        for &document_id in chunk {
            let prepared = prepare_run_with_jobs_on_tx(
                &mut tx,
                document_id,
                stages,
                mode,
                trigger_tag,
                actor,
                priority,
            )
            .await?;
            if let Some(event) = prepared.audit_event {
                audit_events.push(event);
                created += 1;
            }
        }
        for event in audit_events {
            append_audit_tx(&mut tx, event).await?;
        }
        tx.commit().await?;
    }
    Ok((created, document_ids.len() as i64 - created))
}

/// Documents per [`create_runs_for_documents`] transaction. #390
pub const CREATE_RUNS_CHUNK_SIZE: usize = 250;

/// Document ids with a failed enabled stage (`ocr` or `metadata`) that are not currently being
/// reprocessed (no active run). Backs the "re-run all failed" maintenance
/// action so an operator does not have to select them by hand. The active-run
/// exclusion avoids shadowing an in-flight auto-selected run; `create_runs_for_documents`'
/// own per-document guard is a second line of defence.
pub async fn failed_document_ids(pool: &DbPool, stages: &[Stage]) -> Result<Vec<i32>> {
    let rows = sqlx::query(concat!(
        r#"
        select paperless_document_id
          from document_inventory
         where (($1 and ocr_status = 'failed') or ($2 and metadata_status = 'failed'))
           and coalesce(current_run_status, '') not in ("#,
        sql_active_run_statuses!(),
        r#")
         order by paperless_document_id
        "#
    ))
    .bind(stages.contains(&Stage::Ocr))
    .bind(stages.contains(&Stage::Metadata))
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| row.try_get::<i32, _>("paperless_document_id"))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(Into::into)
}

pub(crate) struct PreparedRunCreation {
    pub(crate) run_id: Uuid,
    pub(crate) audit_event: Option<AuditEventInput>,
}

/// Resolve or create one active run and materialise its jobs/inventory state,
/// but leave the `run.created` audit append to the caller. Batch callers first
/// prepare every document, then take the global audit-chain lock; this keeps
/// all unique-index conflict waits ahead of audit serialization.
pub(crate) async fn prepare_run_with_jobs_on_tx(
    tx: &mut Transaction<'_, Postgres>,
    paperless_document_id: i32,
    stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
    priority: Option<i64>,
) -> Result<PreparedRunCreation> {
    anyhow::ensure!(
        !stages.contains(&Stage::Apply),
        "apply is not an executable stage"
    );
    let ordered = Stage::business_sequence(stages);
    let stages = ordered.as_slice();
    if stages.is_empty() {
        return Err(anyhow!("cannot create a run without stages"));
    }

    lock_active_run_document_tx(tx, paperless_document_id).await?;

    let cross_run_priority =
        priority.unwrap_or_else(|| age_derived_priority(paperless_document_id));
    let stages_json = serde_json::to_value(stages)?;
    let mode_text = mode.to_string();
    let run_id = loop {
        let inserted = sqlx::query(concat!(
            r#"
            insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages)
            values ($1, $2, $3, 'queued', $4)
            on conflict (paperless_document_id)
              where status in ("#,
            sql_active_run_statuses!(),
            r#")
            do nothing
            returning id
            "#
        ))
        .bind(paperless_document_id)
        .bind(&mode_text)
        .bind(trigger_tag)
        .bind(&stages_json)
        .fetch_optional(&mut **tx)
        .await?;
        if let Some(row) = inserted {
            break row.try_get("id")?;
        }

        // `ON CONFLICT DO NOTHING` waits for an in-flight conflicting
        // transaction. A concurrent active-to-terminal transition can remove
        // that conflict before this follow-up snapshot; retry in that narrow
        // window instead of surfacing a missing-row error.
        if let Some(row) = sqlx::query(concat!(
            r#"
            select id from pipeline_runs
             where paperless_document_id = $1
               and status in ("#,
            sql_active_run_statuses!(),
            r#")
             order by created_at desc
             limit 1
            "#
        ))
        .bind(paperless_document_id)
        .fetch_optional(&mut **tx)
        .await?
        {
            return Ok(PreparedRunCreation {
                run_id: row.try_get("id")?,
                audit_event: None,
            });
        }
    };

    for (index, stage) in stages.iter().enumerate() {
        sqlx::query(
            r#"
            insert into jobs (run_id, paperless_document_id, stage, status, payload)
            values ($1, $2, $3, 'queued', $4)
            "#,
        )
        .bind(run_id)
        .bind(paperless_document_id)
        .bind(stage.to_string())
        .bind(json!({
            "priority": cross_run_priority,
            "stage_priority": ((index as i32) + 1) * 10,
            // The worker rechecks automatic requests against the enabled
            // stages at claim time. Manual OCR remains an explicit action.
            "workflow_managed": matches!(actor, "worker" | "webhook"),
        }))
        .execute(&mut **tx)
        .await?;
    }

    sqlx::query(
        r#"
        insert into document_inventory (paperless_document_id, current_run_status, last_run_id, updated_at)
        values ($1, 'queued', $2, now())
        on conflict (paperless_document_id)
        do update set current_run_status = 'queued',
                      last_run_id = excluded.last_run_id,
                      updated_at = now()
        "#,
    )
    .bind(paperless_document_id)
    .bind(run_id)
    .execute(&mut **tx)
    .await?;

    Ok(PreparedRunCreation {
        run_id,
        audit_event: Some(AuditEventInput {
            event_type: "run.created".to_owned(),
            actor_type: actor.to_owned(),
            actor_id: None,
            run_id: Some(run_id),
            job_id: None,
            paperless_document_id: Some(paperless_document_id),
            before: None,
            after: Some(json!({ "stages": stages, "mode": mode, "trigger_tag": trigger_tag })),
            metadata: None,
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        }),
    })
}

/// Serialize the active-run lookup and creation only for one Paperless
/// document. The unique partial index remains the final database invariant;
/// this lock turns its expected concurrency conflict into get-or-create
/// behavior for every caller sharing this transaction helper.
pub(crate) async fn lock_active_run_document_tx(
    tx: &mut Transaction<'_, Postgres>,
    paperless_document_id: i32,
) -> Result<()> {
    sqlx::query(
        r#"
        select pg_advisory_xact_lock(
          hashtext('paperless_archivist_active_run_document'),
          $1
        )
        "#,
    )
    .bind(paperless_document_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Acquire a batch's document locks in canonical order before any run-created
/// audit event takes the global audit-chain lock. Re-acquiring a lock later in
/// `prepare_run_with_jobs_on_tx` is transaction-local and re-entrant.
pub(crate) async fn lock_active_run_documents_tx(
    tx: &mut Transaction<'_, Postgres>,
    document_ids: &[i32],
) -> Result<()> {
    let mut document_ids = document_ids.to_vec();
    document_ids.sort_unstable();
    document_ids.dedup();
    for &document_id in &document_ids {
        lock_active_run_document_tx(tx, document_id).await?;
    }
    Ok(())
}

// $1 and $2 are the normalized include/exclude rules. The preview and both
// missing-work actions must agree even for mixed-case, padded Paperless tags.
const MISSING_WORK_FILTER: &str = r#"
    (di.completion_claim_until is null or di.completion_claim_until <= now())
    and ($1::text[] = '{}' or exists (
      select 1 from unnest($1::text[]) as r(name), unnest(di.current_tags) as t(name)
       where lower(r.name collate pg_unicode_fast) = lower(btrim(t.name) collate pg_unicode_fast)))
    and ($2::text[] = '{}' or not exists (
      select 1 from unnest($2::text[]) as r(name), unnest(di.current_tags) as t(name)
       where lower(r.name collate pg_unicode_fast) = lower(btrim(t.name) collate pg_unicode_fast)))
"#;

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct ManualBatchCounts {
    pub missing_ocr: i64,
    pub full: i64,
    pub failed: i64,
}

/// A single inventory snapshot. Group by decision inputs so even a large
/// archive sends only the distinct stage states to the API. A failed rerun
/// uses its own selector and is independent of missing-work tag rules.
pub async fn manual_batch_counts(
    pool: &DbPool,
    stages: &[Stage],
    rules: &WorkflowRules,
) -> Result<ManualBatchCounts> {
    let query = format!(
        r#"
        select di.ocr_status, di.metadata_status, di.has_ocr_completion_tag,
               di.has_tagging_completion_tag, di.has_full_completion_tag,
               count(*) as documents,
               count(*) filter (where {MISSING_WORK_FILTER}) as eligible
          from document_inventory di
         where coalesce(di.current_run_status, '') not in ({active_runs})
         group by di.ocr_status, di.metadata_status, di.has_ocr_completion_tag,
                  di.has_tagging_completion_tag, di.has_full_completion_tag
        "#,
        active_runs = sql_active_run_statuses!(),
    );
    // Both fragments above are static. Rule values are bound separately.
    let rows = sqlx::query(sqlx::AssertSqlSafe(query))
        .bind(WorkflowRules::normalized_tags(&rules.include_tags))
        .bind(WorkflowRules::normalized_tags(&rules.exclude_tags))
        .fetch_all(pool)
        .await?;
    let mut counts = ManualBatchCounts::default();
    for row in rows {
        let state = InventoryStageState::from_row(&row)?;
        let eligible: i64 = row.try_get("eligible")?;
        if stage_needs_work(&state.ocr_status) {
            counts.missing_ocr += eligible;
        }
        if (stages.contains(&Stage::Ocr) && state.ocr_status == "failed")
            || (stages.contains(&Stage::Metadata) && state.metadata_status == "failed")
        {
            counts.failed += row.try_get::<i64, _>("documents")?;
        }
        if !missing_pipeline_stages_for_inventory(stages, &state).is_empty() {
            counts.full += eligible;
        }
    }
    Ok(counts)
}

pub async fn queue_missing_stage(
    pool: &DbPool,
    stage: Stage,
    mode: ProcessingMode,
    actor: &str,
    rules: &WorkflowRules,
    max_documents: Option<i64>,
) -> Result<i64> {
    let column = status_column_for_stage(stage)?;
    let include_tags = WorkflowRules::normalized_tags(&rules.include_tags);
    let exclude_tags = WorkflowRules::normalized_tags(&rules.exclude_tags);
    // Eligibility is fully expressible in SQL for this function, so push the budget as `limit $4`
    // and avoid materialising the entire candidate set in Rust.
    let limit_clause = match max_documents {
        Some(_) => "limit $4",
        None => "",
    };
    // #410: same terminal-status list as `stage_needs_work` (it used to miss
    // `rejected`, so batches re-queued rejected documents).
    let query = format!(
        r#"
        select paperless_document_id
          from document_inventory di
         where {column} <> all($3::text[])
           and coalesce(current_run_status, '') not in ({active_runs})
           and {MISSING_WORK_FILTER}
         order by paperless_document_id
         {limit_clause}
        "#,
        active_runs = sql_active_run_statuses!(),
    );
    // SAFETY: `query` is assembled from static fragments plus the validated
    // `limit_clause`; all caller data flows through bind parameters below.
    let mut builder = sqlx::query(sqlx::AssertSqlSafe(query))
        .bind(&include_tags)
        .bind(&exclude_tags)
        .bind(TERMINAL_STAGE_STATUSES);
    if let Some(limit) = max_documents {
        builder = builder.bind(limit);
    }
    let rows = builder.fetch_all(pool).await?;
    let document_ids = rows
        .into_iter()
        .map(|row| row.try_get::<i32, _>("paperless_document_id"))
        .collect::<std::result::Result<Vec<_>, _>>()?;

    // Amortise one transaction across the whole batch instead of a begin+commit per document.
    let mut tx = pool.begin().await?;
    // Lock the complete ordered candidate set before the first run-created
    // audit takes the audit-chain lock.
    lock_active_run_documents_tx(&mut tx, &document_ids).await?;
    let mut created = 0;
    let mut audit_events = Vec::new();
    for document_id in document_ids {
        // Age-derived priority — newer documents jump ahead of older ones in claim_jobs.
        // "manual-batch" is the operator-initiated bulk path, but we still rank by age so
        // a fresh scan doesn't get blocked behind a backfill triggered minutes earlier.
        let prepared = prepare_run_with_jobs_on_tx(
            &mut tx,
            document_id,
            &[stage],
            mode,
            "manual-batch",
            actor,
            Some(age_derived_priority(document_id)),
        )
        .await?;
        if let Some(event) = prepared.audit_event {
            audit_events.push(event);
            created += 1;
        }
    }
    for event in audit_events {
        append_audit_tx(&mut tx, event).await?;
    }
    tx.commit().await?;
    Ok(created)
}

/// Return documents whose enabled business stages are resolved but whose
/// authoritative global Paperless completion tag is still missing. Active and
/// review-waiting runs are excluded so reconciliation cannot finalize work in
/// progress.
pub async fn completed_document_ids_missing_full_tag(
    pool: &DbPool,
    enabled_stages: &[Stage],
) -> Result<Vec<i32>> {
    let ocr_enabled = enabled_stages.contains(&Stage::Ocr);
    let metadata_enabled = enabled_stages.contains(&Stage::Metadata);
    if !ocr_enabled && !metadata_enabled {
        return Ok(Vec::new());
    }

    sqlx::query_scalar(concat!(
        r#"
        select paperless_document_id
          from document_inventory
         where not has_full_completion_tag
           and (completion_claim_until is null or completion_claim_until <= now())
           and coalesce(current_run_status, '') not in (
                 "#,
        sql_active_run_statuses!(),
        r#"
               )
           and (
                 not $1
                 or ocr_status = any($3::text[])
               )
           and (
                 not $2
                 or metadata_status = any($3::text[])
               )
         order by paperless_document_id
        "#
    ))
    .bind(ocr_enabled)
    .bind(metadata_enabled)
    .bind(TERMINAL_STAGE_STATUSES)
    .fetch_all(pool)
    .await
    .context("select documents missing the full completion tag")
}

/// Reserve a candidate under the run-creation lock, without holding the
/// connection across HTTP. Only a successful remote write sets completion.
/// The lease expires on interruption. A late release cannot cancel a newer lease.
pub async fn reserve_completion_tag_reconcile(
    pool: &DbPool,
    paperless_document_id: i32,
    enabled_stages: &[Stage],
) -> Result<Option<Uuid>> {
    let ocr_enabled = enabled_stages.contains(&Stage::Ocr);
    let metadata_enabled = enabled_stages.contains(&Stage::Metadata);
    if !ocr_enabled && !metadata_enabled {
        return Ok(None);
    }

    let mut tx = pool.begin().await?;
    lock_active_run_document_tx(&mut tx, paperless_document_id).await?;
    let claim = Uuid::now_v7();
    let reserved = sqlx::query(concat!(
        r#"
        update document_inventory
           set completion_claim_id = $5,
               completion_claim_until = now() + interval '5 minutes',
               updated_at = now()
         where paperless_document_id = $1
           and not has_full_completion_tag
           and (completion_claim_until is null or completion_claim_until <= now())
           and coalesce(current_run_status, '') not in (
                 "#,
        sql_active_run_statuses!(),
        r#"
               )
           and (
                 not $2
                 or ocr_status = any($4::text[])
               )
           and (
                 not $3
                 or metadata_status = any($4::text[])
               )
        "#
    ))
    .bind(paperless_document_id)
    .bind(ocr_enabled)
    .bind(metadata_enabled)
    .bind(TERMINAL_STAGE_STATUSES)
    .bind(claim)
    .execute(&mut *tx)
    .await
    .context("recheck and reserve completion-tag reconciliation")?
    .rows_affected()
        > 0;
    tx.commit().await?;
    Ok(reserved.then_some(claim))
}

/// Undo [`reserve_completion_tag_reconcile`] after the Paperless tag write
/// failed. #410
pub async fn release_completion_tag_reservation(
    pool: &DbPool,
    paperless_document_id: i32,
    claim: Uuid,
) -> Result<()> {
    sqlx::query(
        r#"
        update document_inventory
           set completion_claim_id = null,
               completion_claim_until = null,
               updated_at = now()
         where paperless_document_id = $1 and completion_claim_id = $2
        "#,
    )
    .bind(paperless_document_id)
    .bind(claim)
    .execute(pool)
    .await
    .context("release completion-tag reservation")?;
    Ok(())
}

/// Record that the global completion tag now exists in Paperless, so the
/// inventory reflects the write without waiting for the next sync. #410
pub async fn record_full_completion_tag(
    pool: &DbPool,
    paperless_document_id: i32,
    claim: Option<Uuid>,
) -> Result<()> {
    sqlx::query(
        r#"
        update document_inventory
           set has_full_completion_tag = true,
               complete = true,
               completion_claim_id = null,
               completion_claim_until = null,
               updated_at = now()
         where paperless_document_id = $1
           and ($2::uuid is null or completion_claim_id = $2)
        "#,
    )
    .bind(paperless_document_id)
    .bind(claim)
    .execute(pool)
    .await
    .context("record full completion tag")?;
    Ok(())
}

/// Trigger tag used by the worker's automatic document selector.
pub const AUTO_SELECTOR_TRIGGER: &str = "auto-selector";
/// #401: after this many consecutive failed runs (failed runs since the last
/// succeeded run) the auto-selector stops picking the document; an operator
/// rerun or manual batch is required.
pub const AUTO_SELECTOR_FAILED_RUN_CAP: i64 = 5;
/// #401: base cool-off after a failed run before the auto-selector may pick the
/// document again; doubles per consecutive failed run (1h, 2h, 4h, 8h).
pub const AUTO_SELECTOR_FAILED_COOLOFF_BASE_SECONDS: f64 = 3600.0;

/// Queue from the settings snapshot that was used for this inventory scan.
/// A worker waiting behind another selector must discard a stale scan after
/// a settings change, including an archive switch in the same workflow mode.
pub async fn queue_auto_selection(
    pool: &DbPool,
    settings: &RuntimeSettings,
    max_documents: Option<i64>,
) -> Result<i64> {
    if !settings.workflow.mode.auto_select_documents() || settings.workflow.paused {
        return Ok(0);
    }
    queue_pipeline_selection(
        pool,
        PipelineSelection {
            enabled_stages: &settings.workflow.enabled_stages,
            mode: settings.workflow.mode,
            trigger_tag: AUTO_SELECTOR_TRIGGER,
            actor: "worker",
            rules: &settings.workflow.rules,
            max_documents,
            expected_revision: Some(settings.revision.unwrap_or_else(Uuid::nil)),
        },
    )
    .await
}

pub async fn queue_missing_pipeline(
    pool: &DbPool,
    enabled_stages: &[Stage],
    mode: ProcessingMode,
    trigger_tag: &str,
    actor: &str,
    rules: &WorkflowRules,
    max_documents: Option<i64>,
) -> Result<i64> {
    queue_pipeline_selection(
        pool,
        PipelineSelection {
            enabled_stages,
            mode,
            trigger_tag,
            actor,
            rules,
            max_documents,
            expected_revision: None,
        },
    )
    .await
}

struct PipelineSelection<'a> {
    enabled_stages: &'a [Stage],
    mode: ProcessingMode,
    trigger_tag: &'a str,
    actor: &'a str,
    rules: &'a WorkflowRules,
    max_documents: Option<i64>,
    expected_revision: Option<Uuid>,
}

async fn queue_pipeline_selection(pool: &DbPool, selection: PipelineSelection<'_>) -> Result<i64> {
    if selection.enabled_stages.is_empty() {
        return Ok(0);
    }
    let PipelineSelection {
        enabled_stages,
        mode,
        trigger_tag,
        actor,
        rules,
        mut max_documents,
        expected_revision,
    } = selection;
    let include_tags = WorkflowRules::normalized_tags(&rules.include_tags);
    let exclude_tags = WorkflowRules::normalized_tags(&rules.exclude_tags);
    // Eligibility depends on which stages are enabled (Rust-side filter), so we fetch in
    // capped chunks of ~2x budget keyset-paginated by paperless_document_id rather than push
    // a brittle predicate into SQL. When the budget is None, fetch everything in one shot.

    // #401: `stage_needs_work("failed")` is true, so without a cool-off a
    // permanently failing document is re-queued on every selector tick and
    // (ordered by id) can consume the whole hourly/daily budget. Only the
    // automatic selector is throttled; operator-initiated batches and manual
    // reruns bypass the cool-off.
    let apply_failed_cooloff = trigger_tag == AUTO_SELECTOR_TRIGGER;

    // Amortise one transaction across every chunk + per-doc insert. Candidate
    // discovery completes before document locks are taken so no transaction
    // ever acquires a new document lock after taking the audit-chain lock.
    let mut tx = pool.begin().await?;
    if apply_failed_cooloff {
        // Serialize only automatic selectors. READ COMMITTED gives the next
        // statement a fresh snapshot after another selector commits.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended('archivist:auto-selector', 0))")
            .execute(&mut *tx)
            .await?;
        let live = get_runtime_settings_from(&mut *tx).await?;
        if live.workflow.paused
            || live.workflow.mode != mode
            || expected_revision.is_some_and(|expected| live.revision != Some(expected))
        {
            tx.rollback().await?;
            return Ok(0);
        }
        let safety = super::stats::workflow_safety_status_on(&mut *tx, &live).await?;
        if let Some(remaining) = selector_document_budget(&safety) {
            max_documents = Some(max_documents.unwrap_or(remaining).min(remaining));
        }
    }
    let chunk_size = max_documents.map(|limit| limit.saturating_mul(2).max(16));
    let mut candidates: Vec<(i32, Vec<Stage>)> = Vec::new();
    let mut last_seen: i32 = i32::MIN;
    loop {
        if max_documents.is_some_and(|limit| candidates.len() as i64 >= limit) {
            break;
        }
        let limit_clause = match chunk_size {
            Some(_) => "limit $7",
            None => "",
        };
        let query = format!(
            r#"
            select di.paperless_document_id,
                   di.ocr_status,
                   di.metadata_status,
                   di.has_ocr_completion_tag,
                   di.has_tagging_completion_tag,
                   di.has_full_completion_tag
              from document_inventory di
             where coalesce(di.current_run_status, '') not in ({active_runs})
               and {MISSING_WORK_FILTER}
               and di.paperless_document_id > $3
               -- #401: failed-run cool-off for the auto-selector only.
               and (not $4 or not exists (
                     select 1
                       from (
                         select count(*) as failed_runs,
                                max(coalesce(fr.finished_at, fr.updated_at)) as last_failed_at
                           from pipeline_runs fr
                          where fr.paperless_document_id = di.paperless_document_id
                            and fr.status = 'failed'
                            and fr.created_at > coalesce((
                                  select max(sr.created_at)
                                    from pipeline_runs sr
                                   where sr.paperless_document_id = di.paperless_document_id
                                     and sr.status = 'succeeded'
                                ), '-infinity'::timestamptz)
                       ) f
                      where f.failed_runs >= $5
                         or (f.failed_runs > 0
                             and f.last_failed_at > now() - make_interval(
                                   secs => $6 * power(2, least(f.failed_runs - 1, 10))
                                 ))
                   ))
             order by di.paperless_document_id
             {limit_clause}
            "#,
            active_runs = sql_active_run_statuses!(),
        );
        // SAFETY: `query` is assembled from static fragments plus the validated
        // `limit_clause`; all caller data flows through bind parameters below.
        let mut builder = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(&include_tags)
            .bind(&exclude_tags)
            .bind(last_seen)
            .bind(apply_failed_cooloff)
            .bind(AUTO_SELECTOR_FAILED_RUN_CAP)
            .bind(AUTO_SELECTOR_FAILED_COOLOFF_BASE_SECONDS);
        if let Some(size) = chunk_size {
            builder = builder.bind(size);
        }
        let rows = builder.fetch_all(&mut *tx).await?;
        if rows.is_empty() {
            break;
        }
        let fetched = rows.len();
        for row in rows {
            let document_id: i32 = row.try_get("paperless_document_id")?;
            last_seen = document_id.max(last_seen);
            if max_documents.is_some_and(|limit| candidates.len() as i64 >= limit) {
                break;
            }
            let stages = missing_pipeline_stages_for_inventory(
                enabled_stages,
                &InventoryStageState::from_row(&row)?,
            );
            if stages.is_empty() {
                continue;
            }

            candidates.push((document_id, stages));
        }
        // No budget set means we already fetched everything once.
        if chunk_size.is_none() {
            break;
        }
        // No more rows possible than we fetched in this round.
        if chunk_size.is_some_and(|size| fetched < size as usize) {
            break;
        }
    }

    let document_ids = candidates
        .iter()
        .map(|(document_id, _)| *document_id)
        .collect::<Vec<_>>();
    lock_active_run_documents_tx(&mut tx, &document_ids).await?;
    let mut audit_events = Vec::new();
    for (document_id, stages) in &candidates {
        // Age-derived priority — newer documents drain through the full
        // pipeline (OCR -> Metadata) before older queued documents.
        let prepared = prepare_run_with_jobs_on_tx(
            &mut tx,
            *document_id,
            stages,
            mode,
            trigger_tag,
            actor,
            Some(age_derived_priority(*document_id)),
        )
        .await?;
        if let Some(event) = prepared.audit_event {
            audit_events.push(event);
        }
    }
    let created = audit_events.len() as i64;
    for event in audit_events {
        append_audit_tx(&mut tx, event).await?;
    }
    tx.commit().await?;
    Ok(created)
}

pub(crate) struct InventoryStageState {
    pub(crate) ocr_status: String,
    pub(crate) metadata_status: String,
    pub(crate) has_ocr_completion_tag: bool,
    pub(crate) has_tagging_completion_tag: bool,
    pub(crate) has_full_completion_tag: bool,
}

impl InventoryStageState {
    pub(crate) fn next_required_stage(&self, stages: &[Stage]) -> Option<String> {
        missing_pipeline_stages_for_inventory(stages, self)
            .first()
            .map(ToString::to_string)
    }

    pub(crate) fn from_row(row: &PgRow) -> Result<Self> {
        Ok(Self {
            ocr_status: row.try_get("ocr_status")?,
            metadata_status: row.try_get("metadata_status")?,
            has_ocr_completion_tag: row.try_get("has_ocr_completion_tag")?,
            has_tagging_completion_tag: row.try_get("has_tagging_completion_tag")?,
            has_full_completion_tag: row.try_get("has_full_completion_tag")?,
        })
    }
}

pub(crate) fn missing_pipeline_stages_for_inventory(
    enabled_stages: &[Stage],
    state: &InventoryStageState,
) -> Vec<Stage> {
    if state.has_full_completion_tag {
        return Vec::new();
    }

    Stage::business_sequence(enabled_stages)
        .into_iter()
        .filter(|stage| match stage {
            Stage::Ocr => !state.has_ocr_completion_tag && stage_needs_work(&state.ocr_status),
            // The consolidated stage's own status column decides. The six
            // legacy per-field columns this arm used to OR in (v1.3 snapshot
            // support) were dropped in migration 0039 — they had been the
            // constant 'unknown' on every row since the v1.4.0 consolidation,
            // which made this arm enqueue Metadata for EVERY document without
            // the legacy tagging-completion tag, even ones whose
            // metadata_status was already 'succeeded'.
            Stage::Metadata => {
                !state.has_tagging_completion_tag && stage_needs_work(&state.metadata_status)
            }
            Stage::Apply => false,
        })
        .collect()
}

/// Inventory stage statuses that count as resolved: no further automatic work.
/// `rejected` is deliberately terminal — an operator declined the suggestion,
/// so the document gets the global processed tag via completion
/// reconciliation and is excluded from further automatic selection; a manual
/// rerun remains possible. Single source for `stage_needs_work`,
/// `queue_missing_stage` and completion reconciliation. #410
pub const TERMINAL_STAGE_STATUSES: &[&str] = &["succeeded", "skipped", "not_needed", "rejected"];

fn stage_needs_work(status: &str) -> bool {
    !TERMINAL_STAGE_STATUSES.contains(&status)
}

/// Header for the most recent metadata-stage `pipeline_runs` row of a document.
/// Mirrors the fields the diagnostic UI needs without depending on the global
/// `pipeline_runs` row struct.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetadataRunHeader {
    pub run_id: Uuid,
    pub paperless_document_id: i32,
    pub status: String,
    pub created_at: Timestamp,
    pub finished_at: Option<Timestamp>,
}

/// Most recent `ai_artifacts` row for a given run + `stage = 'metadata'`.
/// Carries model/provider for the run header and `normalized_output` so the
/// frontend can render the raw LLM suggestion.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetadataArtifact {
    pub id: Uuid,
    pub model: String,
    pub provider: String,
    pub normalized_output: Option<Value>,
    pub created_at: Timestamp,
}

/// One `review_items` row scoped to a metadata-stage run. Stage stays as a
/// string (not parsed `Stage`) because legacy in-flight v1.3 runs may still be
/// drained against legacy per-field stages and the diagnostic should not crash
/// on an unrecognised value — it just won't be matched against any of the six
/// metadata fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetadataReviewItem {
    pub id: Uuid,
    pub run_id: Uuid,
    pub stage: String,
    pub status: String,
    pub suggested_patch: Value,
    pub edited_patch: Option<Value>,
    pub validation_warnings: Value,
    pub created_at: Timestamp,
}

/// The most recent confirmed metadata write for the run, with the fields
/// from all successful metadata patches combined into `after`,
/// keyed by `title` / `correspondent` (id) / `document_type` (id) / `created`
/// (document_date) / `tags` (Vec<i32>) / `custom_fields` (redacted summary).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetadataApplyAudit {
    pub id: Uuid,
    pub run_id: Uuid,
    pub after: Option<Value>,
    pub outcome: String,
    pub created_at: Timestamp,
}

/// Most recent metadata-stage `pipeline_runs` row for a document.
///
/// "Metadata-stage" means: the run has a `jobs` row with `stage = 'metadata'`
/// or, for legacy v1.3.x runs queued before the consolidation, any of the
/// per-field stages (`title`, `correspondent`, `document_type`,
/// `document_date`, `tags`, `fields`). We use the broad set so the diagnostic
/// still works against in-flight legacy runs.
pub async fn latest_metadata_run_for_document(
    pool: &DbPool,
    paperless_document_id: i32,
) -> Result<Option<MetadataRunHeader>> {
    let row = sqlx::query(
        r#"
        select pr.id as run_id,
               pr.paperless_document_id as paperless_document_id,
               pr.status as status,
               pr.created_at as created_at,
               pr.finished_at as finished_at
          from pipeline_runs pr
         where pr.paperless_document_id = $1
           and exists (
             select 1
               from jobs j
              where j.run_id = pr.id
                and j.stage in (
                  'metadata',
                  'title',
                  'correspondent',
                  'document_type',
                  'document_date',
                  'tags',
                  'fields'
                )
           )
         order by pr.created_at desc
         limit 1
        "#,
    )
    .bind(paperless_document_id)
    .fetch_optional(pool)
    .await?;
    row.map(|row| -> Result<MetadataRunHeader> {
        Ok(MetadataRunHeader {
            run_id: row.try_get("run_id")?,
            paperless_document_id: row.try_get("paperless_document_id")?,
            status: row.try_get("status")?,
            created_at: row.try_get("created_at")?,
            finished_at: row.try_get("finished_at")?,
        })
    })
    .transpose()
}

/// Most recent `ai_artifacts` row for a metadata-stage run.
///
/// Returns `None` when the LLM call has not produced an artifact yet (e.g. the
/// run is still `queued` or failed before the metadata stage executed).
pub async fn latest_metadata_artifact_for_run(
    pool: &DbPool,
    run_id: Uuid,
) -> Result<Option<MetadataArtifact>> {
    let row = sqlx::query(
        r#"
        select id,
               model,
               provider,
               normalized_output,
               created_at
          from ai_artifacts
         where run_id = $1
           and stage = 'metadata'
         order by created_at desc
         limit 1
        "#,
    )
    .bind(run_id)
    .fetch_optional(pool)
    .await?;
    row.map(|row| -> Result<MetadataArtifact> {
        Ok(MetadataArtifact {
            id: row.try_get("id")?,
            model: row.try_get("model")?,
            provider: row.try_get("provider")?,
            normalized_output: row.try_get("normalized_output")?,
            created_at: row.try_get("created_at")?,
        })
    })
    .transpose()
}

/// All `review_items` rows for a metadata-stage run, ordered by creation time.
///
/// Returns an empty `Vec` for runs that produced no review items (full-auto
/// happy path) or for runs that have not reached the validation stage yet.
pub async fn metadata_review_items_for_run(
    pool: &DbPool,
    run_id: Uuid,
) -> Result<Vec<MetadataReviewItem>> {
    let rows = sqlx::query(
        r#"
        select id,
               run_id,
               stage,
               status,
               suggested_patch,
               edited_patch,
               validation_warnings,
               created_at
          from review_items
         where run_id = $1
         order by created_at asc
        "#,
    )
    .bind(run_id)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| -> Result<MetadataReviewItem> {
            Ok(MetadataReviewItem {
                id: row.try_get("id")?,
                run_id: row.try_get("run_id")?,
                stage: row.try_get("stage")?,
                status: row.try_get("status")?,
                suggested_patch: row.try_get("suggested_patch")?,
                edited_patch: row.try_get("edited_patch")?,
                validation_warnings: row.try_get("validation_warnings")?,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect()
}

/// Confirmed or reconciled metadata writes, including historical events.
/// An OCR write on the same run must not set the metadata timestamp. A run
/// can contain multiple independently reviewed metadata patches.
pub async fn latest_apply_audit_for_run(
    pool: &DbPool,
    run_id: Uuid,
) -> Result<Option<MetadataApplyAudit>> {
    let row = sqlx::query(
        r#"
        with writes as (
          select e.id, e.run_id, e.outcome, e.created_at, e.chain_position,
                 case when e.metadata #>> '{context,business_tags}' = 'false'
                      then e.after - 'tags' else e.after end as after
            from audit_events e
            left join jobs j on j.id = e.job_id and j.run_id = e.run_id
           where e.run_id = $1 and e.outcome = 'success'
             and e.event_type in ('document.patch_confirmed', 'document.patch_reconciled', 'document.patch_applied')
             and jsonb_typeof(e.after) = 'object'
             and (j.stage in ('metadata', 'title', 'correspondent', 'document_type', 'document_date', 'tags', 'fields')
                  or (e.job_id is null and not (e.after ? 'content')
                      and e.after ?| array['title','created','correspondent','document_type','tags','custom_fields']))
        )
        select id, run_id, outcome, created_at,
               (select jsonb_object_agg(f.key, f.value order by w.chain_position)
                  from writes w cross join lateral jsonb_each(w.after) f) as after
          from writes
         where after ?| array['title','created','correspondent','document_type','tags','custom_fields']
         order by chain_position desc
         limit 1
        "#,
    )
    .bind(run_id)
    .fetch_optional(pool)
    .await?;
    row.map(|row| -> Result<MetadataApplyAudit> {
        // `audit_events.run_id` is nullable in the schema, but the row is
        // filtered by `run_id = $1` so the bind value is the canonical id.
        // Pulling it from `row.try_get` would force `Option<Uuid>` handling
        // for no real benefit.
        let _: Option<Uuid> = row.try_get("run_id")?;
        Ok(MetadataApplyAudit {
            id: row.try_get("id")?,
            run_id,
            after: row.try_get("after")?,
            outcome: row.try_get("outcome")?,
            created_at: row.try_get("created_at")?,
        })
    })
    .transpose()
}

// ---------------------------------------------------------------------------
// AI provider cooldowns (v1.5.27 — quota-aware backoff).
//
// When a provider replies 429 with a `usage limit` / `quota` signal in the
// body, the worker writes a cooldown record so subsequent claim cycles
// requeue jobs whose stage would route to that provider rather than burn
// per-job retries. The dashboard reads `list_active_provider_cooldowns` to
// surface "provider X paused until Y" warnings.
// ---------------------------------------------------------------------------
