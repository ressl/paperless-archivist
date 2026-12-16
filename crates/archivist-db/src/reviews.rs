//! Review items, decisions, retries and apply intents.

use super::*;

/// Expected outcomes of a review decision that are not server faults
/// (double click, two reviewers racing, stale UI). #391
#[derive(Debug, Clone, Copy, Error, PartialEq, Eq)]
pub enum ReviewDecisionError {
    #[error("review item does not exist")]
    NotFound,
    #[error("review item is not pending")]
    NotPending,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewItemRecord {
    pub id: Uuid,
    #[serde(skip)]
    pub apply_claim_id: Option<Uuid>,
    /// None once the originating run has been pruned by the runs retention
    /// (review_items.run_id is ON DELETE SET NULL since migration 0041).
    /// Always present while the run is alive — retention only deletes
    /// terminal runs.
    pub run_id: Option<Uuid>,
    pub job_id: Option<Uuid>,
    pub paperless_document_id: i32,
    pub stage: Stage,
    pub status: String,
    pub suggested_patch: Value,
    pub edited_patch: Option<Value>,
    #[serde(skip_serializing)]
    pub baseline: Value,
    pub conflict_fields: Value,
    pub conflicted_at: Option<Timestamp>,
    pub validation_warnings: Value,
    pub debug_context: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paperless_title: Option<String>,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone)]
pub struct ApplyIntentInput {
    pub source: String,
    pub source_key: String,
    pub owner_type: String,
    pub owner_id: String,
    pub paperless_document_id: i32,
    pub run_id: Option<Uuid>,
    pub job_id: Option<Uuid>,
    pub review_id: Option<Uuid>,
    pub patch_hash: String,
    pub patch: Value,
    pub before: Option<Value>,
    pub metadata: Value,
    pub review_revert_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyIntentRecord {
    pub attempt_id: Uuid,
    pub source: String,
    pub source_key: String,
    pub owner_type: String,
    pub owner_id: String,
    pub paperless_document_id: i32,
    pub run_id: Option<Uuid>,
    pub job_id: Option<Uuid>,
    pub review_id: Option<Uuid>,
    pub patch_hash: String,
    pub patch: Value,
    pub before: Option<Value>,
    pub response: Option<Value>,
    pub metadata: Value,
    pub review_revert_status: Option<String>,
    pub state: String,
    pub last_error: Option<String>,
    pub request_started_at: Option<Timestamp>,
    pub confirmed_at: Option<Timestamp>,
    pub finalized_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// Insert a review item for `job` and flip job/run/inventory to
/// `waiting_review`. Like `complete_job`/`fail_job`, the job update is fenced
/// on `lease_owner`: a worker whose lease was reclaimed gets `Ok(None)` and
/// must stop instead of inserting review items for a job another replica now
/// owns. A job already in `waiting_review` still matches for the same owner,
/// so one stage can create several per-field items back to back.
pub async fn create_review_item(
    pool: &DbPool,
    job: &JobRecord,
    suggested_patch: Value,
    validation_warnings: Value,
    baseline: Value,
    lease_owner: &str,
) -> Result<Option<Uuid>> {
    Ok(create_review_items(
        pool,
        job,
        vec![(suggested_patch, validation_warnings)],
        baseline,
        lease_owner,
    )
    .await?
    .and_then(|items| items.into_iter().next()))
}

/// Publish the whole job's review group in one transaction (#461). No decision
/// can observe a partial sibling set or settle the job while it is being built.
pub async fn create_review_items(
    pool: &DbPool,
    job: &JobRecord,
    items: Vec<(Value, Value)>,
    baseline: Value,
    lease_owner: &str,
) -> Result<Option<Vec<Uuid>>> {
    if items.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let mut tx = pool.begin().await?;
    let fenced = sqlx::query(
        r#"
        update jobs
           set status = 'waiting_review', updated_at = now()
         where id = $1
           and lease_owner = $2
           and status in ('running', 'waiting_review')
        "#,
    )
    .bind(job.id)
    .bind(lease_owner)
    .execute(&mut *tx)
    .await?;
    if fenced.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(None);
    }

    let mut ids = Vec::with_capacity(items.len());
    for (suggested_patch, validation_warnings) in items {
        let id: Uuid = sqlx::query(
            r#"
        insert into review_items (
          run_id, job_id, paperless_document_id, stage, status,
          suggested_patch, validation_warnings, baseline
        )
        values ($1, $2, $3, $4, 'pending', $5, $6, $7)
        returning id
        "#,
        )
        .bind(job.run_id)
        .bind(job.id)
        .bind(job.paperless_document_id)
        .bind(job.stage.to_string())
        .bind(&suggested_patch)
        .bind(&validation_warnings)
        .bind(&baseline)
        .fetch_one(&mut *tx)
        .await?
        .try_get("id")?;

        ids.push(id);
    }
    transition_run_tx(&mut tx, job.run_id, RunTransition::AwaitingReview, None).await?;
    set_inventory_stage_status_tx(
        &mut tx,
        job.paperless_document_id,
        job.stage,
        "waiting_review",
        None,
        true,
        Some(job.run_id),
    )
    .await?;
    // #439: the badge used to stay on `running` while the run waited for a
    // decision, breaking the #303 mirror invariant.
    mirror_run_status_tx(&mut tx, &[job.run_id], None).await?;
    // Take the global audit-chain lock only after run/inventory locks,
    // matching the ordering of the single-item and job completion paths.
    for id in &ids {
        append_audit_tx(
            &mut tx,
            AuditEventInput {
                event_type: "review.created".to_owned(),
                actor_type: "worker".to_owned(),
                actor_id: None,
                run_id: Some(job.run_id),
                job_id: Some(job.id),
                paperless_document_id: Some(job.paperless_document_id),
                before: None,
                after: Some(json!({ "review_id": id, "stage": job.stage })),
                metadata: None,
                outcome: "success".to_owned(),
                error_message: None,
                source_ip: None,
                user_agent: None,
            },
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Some(ids))
}

pub async fn list_reviews(
    pool: &DbPool,
    status: Option<&str>,
    limit: i64,
) -> Result<Vec<ReviewItemRecord>> {
    let mut conn = pool.acquire().await?;
    review_rows(&mut conn, status, None, limit, 0, &[]).await
}

pub async fn pending_reviews_by_id(pool: &DbPool, ids: &[Uuid]) -> Result<Vec<ReviewItemRecord>> {
    let mut conn = pool.acquire().await?;
    review_rows(
        &mut conn,
        Some("pending"),
        Some(ids),
        ids.len() as i64,
        0,
        &[],
    )
    .await
}

pub struct ReviewPage {
    pub settings: RuntimeSettings,
    pub items: Vec<ReviewItemRecord>,
    pub total: i64,
    pub offset: i64,
    pub catalog: ReviewCatalog,
}

#[derive(Default, Serialize)]
pub struct ReviewCatalog {
    tags: HashMap<i32, String>,
    custom_fields: HashMap<i32, String>,
}

// Fetch only names referenced on the page, in one round trip. Missing mirror
// entries and legacy patches keep their original identifiers on the card.
async fn review_catalog(
    conn: &mut PgConnection,
    items: &[ReviewItemRecord],
) -> Result<ReviewCatalog> {
    let mut catalog = ReviewCatalog::default();
    let mut tags = Vec::new();
    let mut fields = Vec::new();
    let id = |v: &Value| i32::try_from(v.as_i64()?).ok();
    for item in items {
        let patch = item.edited_patch.as_ref().unwrap_or(&item.suggested_patch);
        if let Some(values) = patch.get("tags").and_then(Value::as_array) {
            tags.extend(values.iter().filter_map(id));
        }
        if let Some(values) = patch.get("custom_fields").and_then(Value::as_array) {
            fields.extend(values.iter().filter_map(|v| id(v.get("field")?)));
        }
    }
    if tags.is_empty() && fields.is_empty() {
        return Ok(catalog);
    }
    let rows = sqlx::query_as::<_, (bool, i32, String)>(
        "select true, id, name from paperless_tags where id = any($1)
         union all
         select false, id, name from paperless_custom_fields where id = any($2)",
    )
    .bind(&tags)
    .bind(&fields)
    .fetch_all(conn)
    .await?;
    for (is_tag, id, name) in rows {
        if is_tag {
            catalog.tags.insert(id, name);
        } else {
            catalog.custom_fields.insert(id, name);
        }
    }
    Ok(catalog)
}

/// A direct link opens the page containing its review, even in a long queue.
/// Rank, count and rows must agree if another reviewer acts during the read.
pub async fn review_page(
    pool: &DbPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
    focus_id: Option<Uuid>,
) -> Result<ReviewPage> {
    let mut tx = pool.begin().await?;
    sqlx::query("set transaction isolation level repeatable read, read only")
        .execute(&mut *tx)
        .await?;
    let limit = limit.clamp(1, 500);
    let total = count_reviews(&mut *tx, status).await?;
    let mut offset = offset.max(0);
    if let Some(id) = focus_id {
        // Count through the target (inclusive). Missing or already decided
        // targets produce zero, so callers can show the ordinary page.
        let through = sqlx::query_scalar::<_, i64>(
            r#"
            select count(*) from review_items ri
             where ($1::text is null or ri.status = $1)
               and (ri.created_at, ri.id) >= (
                    select created_at, id from review_items
                    where id = $2 and ($1::text is null or status = $1)
               )
            "#,
        )
        .bind(status)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if through > 0 {
            offset = ((through - 1) / limit) * limit;
        }
    }
    // Deciding the last review on the final page returns to the preceding page.
    if offset >= total {
        offset = (total - 1).max(0) / limit * limit;
    }
    let settings = get_runtime_settings_from(&mut *tx).await?;
    let items = review_rows(
        &mut tx,
        status,
        None,
        limit,
        offset,
        &settings.workflow.enabled_stages,
    )
    .await?;
    let catalog = review_catalog(&mut tx, &items).await?;
    tx.commit().await?;
    Ok(ReviewPage {
        settings,
        items,
        total,
        offset,
        catalog,
    })
}

async fn review_rows(
    conn: &mut PgConnection,
    status: Option<&str>,
    ids: Option<&[Uuid]>,
    limit: i64,
    offset: i64,
    stages: &[Stage],
) -> Result<Vec<ReviewItemRecord>> {
    let mut query = QueryBuilder::<Postgres>::new(
        r#"
        select ri.id, ri.run_id, ri.job_id, ri.paperless_document_id, ri.stage, ri.status,
               ri.suggested_patch, ri.edited_patch, ri.baseline,
               ri.conflict_fields, ri.conflicted_at,
               ri.validation_warnings, ri.created_at,
               di.title as paperless_title, di.paperless_document_id is not null as has_inventory,
               di.ocr_status, di.metadata_status, di.has_ocr_completion_tag,
               di.has_tagging_completion_tag, di.has_full_completion_tag,
               jsonb_build_object(
                 'detected_language', di.detected_language,
                 'detected_language_confidence', di.detected_language_confidence,
                 'detected_language_source', di.detected_language_source,
                 'current_run_status', di.current_run_status,
                 'last_error', di.last_error
               ) as debug_context
          from review_items ri
          left join document_inventory di
            on di.paperless_document_id = ri.paperless_document_id
         where true
        "#,
    );
    if let Some(status) = status {
        query.push(" and ri.status = ").push_bind(status);
    }
    if let Some(ids) = ids {
        query.push(" and ri.id = any(").push_bind(ids).push(")");
    }
    query
        .push(" order by ri.created_at desc, ri.id desc limit ")
        .push_bind(limit)
        .push(" offset ")
        .push_bind(offset);
    let rows = query.build().fetch_all(conn).await?;
    rows.into_iter()
        .map(|row| {
            // Reviews can outlive the inventory entry. Do not invent a missing
            // step for a document that has disappeared from the archive.
            let next = if !stages.is_empty() && row.try_get::<bool, _>("has_inventory")? {
                InventoryStageState::from_row(&row)?.next_required_stage(stages)
            } else {
                None
            };
            let mut item = review_list_item_from_row(row)?;
            if let Some(Value::Object(debug)) = item.debug_context.as_mut() {
                debug.insert("next_required_stage".into(), json!(next));
            }
            Ok(item)
        })
        .collect()
}

fn review_list_item_from_row(row: PgRow) -> Result<ReviewItemRecord> {
    let stage: String = row.try_get("stage")?;
    Ok(ReviewItemRecord {
        apply_claim_id: None,
        id: row.try_get("id")?,
        run_id: row.try_get("run_id")?,
        job_id: row.try_get("job_id")?,
        paperless_document_id: row.try_get("paperless_document_id")?,
        stage: stage.parse()?,
        status: row.try_get("status")?,
        suggested_patch: row.try_get("suggested_patch")?,
        edited_patch: row.try_get("edited_patch")?,
        baseline: row.try_get("baseline")?,
        conflict_fields: row.try_get("conflict_fields")?,
        conflicted_at: row.try_get("conflicted_at")?,
        validation_warnings: row.try_get("validation_warnings")?,
        debug_context: row.try_get("debug_context")?,
        paperless_title: row.try_get("paperless_title").ok(),
        created_at: row.try_get("created_at")?,
    })
}

/// Load one review by ID only while it is still `pending`, independent of
/// how deep it sits in the backlog. #395
pub async fn get_pending_review(
    pool: &DbPool,
    review_id: Uuid,
) -> Result<Option<ReviewItemRecord>> {
    let row = sqlx::query(
        r#"
        select ri.id, ri.run_id, ri.job_id, ri.paperless_document_id, ri.stage, ri.status,
               ri.suggested_patch, ri.edited_patch, ri.baseline,
               ri.conflict_fields, ri.conflicted_at,
               ri.validation_warnings, ri.created_at,
               di.title as paperless_title,
               null::jsonb as debug_context
          from review_items ri
          left join document_inventory di
            on di.paperless_document_id = ri.paperless_document_id
         where ri.id = $1 and ri.status = 'pending'
        "#,
    )
    .bind(review_id)
    .fetch_optional(pool)
    .await?;
    row.map(review_list_item_from_row).transpose()
}

/// Count review items matching the same optional `status` filter used by
/// [`list_reviews`]. Lets the API report an honest total alongside a clamped page.
pub async fn count_reviews<'e>(db: impl sqlx::PgExecutor<'e>, status: Option<&str>) -> Result<i64> {
    let count = if let Some(status) = status {
        sqlx::query_scalar::<_, i64>(r#"select count(*) from review_items where status = $1"#)
            .bind(status)
            .fetch_one(db)
            .await?
    } else {
        sqlx::query_scalar::<_, i64>(r#"select count(*) from review_items"#)
            .fetch_one(db)
            .await?
    };
    Ok(count)
}

/// Archive binding for previews and retries, including terminal reviews.
pub async fn review_archive_context(
    pool: &DbPool,
    review_id: Uuid,
) -> Result<Option<(i32, Value)>> {
    sqlx::query("select paperless_document_id, baseline from review_items where id = $1")
        .bind(review_id)
        .fetch_optional(pool)
        .await?
        .map(|row| {
            Ok((
                row.try_get("paperless_document_id")?,
                row.try_get("baseline")?,
            ))
        })
        .transpose()
}

#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error(
    "review or apply belongs to another Paperless archive, or predates archive binding; reject and queue a new review in the intended archive"
)]
pub struct ApplyArchiveMismatch;

/// Paperless document id a review item belongs to (any status). The preview
/// proxy is keyed by review id so only documents that are in the review queue
/// can be fetched through Archivist's Paperless token. #445
pub async fn review_document_id(pool: &DbPool, review_id: Uuid) -> Result<Option<i32>> {
    Ok(
        sqlx::query_scalar("select paperless_document_id from review_items where id = $1")
            .bind(review_id)
            .fetch_optional(pool)
            .await?,
    )
}

/// Result of [`retry_review_with_overrides`]. The non-`Queued` variants are
/// expected client-visible states, reported without side effects. #445
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReviewRetryOutcome {
    Queued {
        run_id: Uuid,
        rejected_review_ids: Vec<Uuid>,
    },
    /// Only metadata-stage reviews can be regenerated with another model/prompt.
    UnsupportedStage,
    /// A disabled stage cannot replace the pending suggestions.
    StageDisabled,
    /// The selected provider changed after the request was validated.
    ProviderChanged,
    /// A sibling review of the same job is approved/edited/applying; the
    /// original run cannot be closed without racing that apply.
    SiblingInFlight,
    /// Closing the reviews left an active run for the document (e.g. a later
    /// stage still queued), so a fresh run cannot be created.
    ActiveRun,
}

/// "Retry with ...": reject every still-pending review of the same job and
/// queue a new metadata-only run whose job payload carries `overrides`
/// (see `archivist_core::MetadataRetryOverrides`). Everything happens in one
/// transaction, so a conflict leaves the reviews untouched. #445
pub async fn retry_review_with_overrides(
    pool: &DbPool,
    review_id: Uuid,
    actor_id: Uuid,
    overrides: &Value,
) -> Result<ReviewRetryOutcome> {
    let mut tx = pool.begin().await?;
    let Some(review) = sqlx::query(
        "select job_id, paperless_document_id, stage, status from review_items where id = $1",
    )
    .bind(review_id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        tx.rollback().await?;
        return Err(ReviewDecisionError::NotFound.into());
    };
    let status: String = review.try_get("status")?;
    if status != "pending" {
        tx.rollback().await?;
        return Err(ReviewDecisionError::NotPending.into());
    }
    let stage: String = review.try_get("stage")?;
    if stage != Stage::Metadata.to_string() {
        tx.rollback().await?;
        return Ok(ReviewRetryOutcome::UnsupportedStage);
    }
    let document_id: i32 = review.try_get("paperless_document_id")?;
    let job_id: Option<Uuid> = review.try_get("job_id")?;

    // Same lock order as run creation: the document lock first, audit last.
    lock_active_run_document_tx(&mut tx, document_id).await?;

    // The dialog may have opened before an operator disabled metadata. Keep
    // the setting stable through the rejection and the replacement enqueue.
    let live = read_runtime_settings_tx(&mut tx).await?;
    if !live.workflow.enabled_stages.contains(&Stage::Metadata) {
        tx.rollback().await?;
        return Ok(ReviewRetryOutcome::StageDisabled);
    }
    let requested =
        serde_json::from_value::<archivist_core::MetadataRetryOverrides>(overrides.clone())?;
    if requested.normalized().validate(&live.ai).is_err() {
        tx.rollback().await?;
        return Ok(ReviewRetryOutcome::ProviderChanged);
    }

    // Siblings share the job; a job-less (legacy) review is its own aggregate.
    let siblings =
        sqlx::query("select id, status from review_items where job_id = $1 or id = $2 for update")
            .bind(job_id)
            .bind(review_id)
            .fetch_all(&mut *tx)
            .await?;
    let mut pending = Vec::new();
    for sibling in &siblings {
        let id: Uuid = sibling.try_get("id")?;
        let sibling_status: String = sibling.try_get("status")?;
        match sibling_status.as_str() {
            "pending" => pending.push(id),
            "rejected" | "applied" => {}
            _ => {
                tx.rollback().await?;
                return Ok(ReviewRetryOutcome::SiblingInFlight);
            }
        }
    }
    // The row lock above may have waited on a concurrent decision.
    if !pending.contains(&review_id) {
        tx.rollback().await?;
        return Err(ReviewDecisionError::NotPending.into());
    }

    let rejected = sqlx::query(
        r#"
        update review_items
           set status = 'rejected',
               initial_decision = coalesce(initial_decision, 'rejected'),
               reviewed_by = $2,
               reviewed_at = now(),
               conflict_fields = '[]'::jsonb,
               conflicted_at = null
         where id = any($1) and status = 'pending'
        returning id, run_id, suggested_patch
        "#,
    )
    .bind(&pending)
    .bind(actor_id)
    .fetch_all(&mut *tx)
    .await?;
    if let Some(job_id) = job_id {
        finalize_review_aggregate_tx(
            &mut tx,
            job_id,
            review_id,
            "user",
            Some(actor_id.to_string()),
        )
        .await?;
    }

    let prepared = prepare_run_with_jobs_on_tx(
        &mut tx,
        document_id,
        &[Stage::Metadata],
        ProcessingMode::ManualReview,
        "review-retry",
        "user",
        Some(0),
    )
    .await?;
    let Some(run_created) = prepared.audit_event else {
        // Reused an existing active run: never attach overrides to it.
        tx.rollback().await?;
        return Ok(ReviewRetryOutcome::ActiveRun);
    };
    sqlx::query(
        r#"
        update jobs
           set payload = payload || jsonb_build_object($2::text, $3::jsonb)
         where run_id = $1 and stage = 'metadata'
        "#,
    )
    .bind(prepared.run_id)
    .bind(archivist_core::METADATA_RETRY_OVERRIDES_KEY)
    .bind(overrides)
    .execute(&mut *tx)
    .await?;

    let mut rejected_review_ids = Vec::with_capacity(rejected.len());
    for row in rejected {
        let id: Uuid = row.try_get("id")?;
        rejected_review_ids.push(id);
        append_audit_tx(
            &mut tx,
            AuditEventInput {
                event_type: "review.rejected".to_owned(),
                actor_type: "user".to_owned(),
                actor_id: Some(actor_id.to_string()),
                run_id: row.try_get("run_id")?,
                job_id,
                paperless_document_id: Some(document_id),
                before: Some(row.try_get("suggested_patch")?),
                after: None,
                metadata: Some(json!({
                    "review_id": id,
                    "stage": stage,
                    "reason": "retry",
                    "retry_run_id": prepared.run_id
                })),
                outcome: "success".to_owned(),
                error_message: None,
                source_ip: None,
                user_agent: None,
            },
        )
        .await?;
    }
    append_audit_tx(&mut tx, run_created).await?;
    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: "review.retried".to_owned(),
            actor_type: "user".to_owned(),
            actor_id: Some(actor_id.to_string()),
            run_id: Some(prepared.run_id),
            job_id: None,
            paperless_document_id: Some(document_id),
            before: None,
            after: None,
            metadata: Some(json!({
                "review_id": review_id,
                "rejected_reviews": rejected_review_ids.len(),
                "overrides": overrides
            })),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(ReviewRetryOutcome::Queued {
        run_id: prepared.run_id,
        rejected_review_ids,
    })
}

pub async fn review_decision(
    pool: &DbPool,
    review_id: Uuid,
    status: &str,
    edited_patch: Option<Value>,
    actor_id: Uuid,
) -> Result<()> {
    review_decision_with_baseline(pool, review_id, status, edited_patch, actor_id, None).await
}

/// A signed, reviewer-confirmed snapshot may replace a conflicted baseline,
/// but only while the exact conflict that was inspected is still current.
pub struct ReviewBaselineResolution {
    pub expected_baseline: Value,
    pub expected_conflicted_at: Timestamp,
    pub baseline: Value,
}

pub async fn review_decision_with_baseline(
    pool: &DbPool,
    review_id: Uuid,
    status: &str,
    edited_patch: Option<Value>,
    actor_id: Uuid,
    resolution: Option<ReviewBaselineResolution>,
) -> Result<()> {
    review_decision_checked(
        pool,
        review_id,
        status,
        edited_patch,
        actor_id,
        resolution,
        None,
    )
    .await
}

/// An auto-fix decision must still refer to the unedited snapshot the
/// reviewer approved. The predicate is evaluated by the deciding UPDATE.
pub async fn auto_fix_review_decision(
    pool: &DbPool,
    item: &ReviewItemRecord,
    status: &str,
    edited_patch: Option<Value>,
    actor_id: Uuid,
) -> Result<()> {
    review_decision_checked(
        pool,
        item.id,
        status,
        edited_patch,
        actor_id,
        None,
        Some(item),
    )
    .await
}

async fn review_decision_checked(
    pool: &DbPool,
    review_id: Uuid,
    status: &str,
    edited_patch: Option<Value>,
    actor_id: Uuid,
    resolution: Option<ReviewBaselineResolution>,
    expected: Option<&ReviewItemRecord>,
) -> Result<()> {
    // #439: legal decision targets come from the review transition table.
    if ReviewStatus::parse(status)
        .and_then(|to| ReviewTransition::Decided(to).to())
        .is_none()
    {
        return Err(anyhow!("invalid review decision status"));
    }
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        r#"
        update review_items
           set status = $2,
               edited_patch = coalesce($3, edited_patch),
               initial_decision = coalesce(initial_decision, $2),
               baseline = coalesce($5, baseline),
               reviewed_by = $4,
               reviewed_at = now(),
               conflict_fields = '[]'::jsonb,
               conflicted_at = null
         where id = $1 and status = 'pending'
           and ($5::jsonb is null or (baseline = $6 and conflicted_at = $7))
           and ($8::jsonb is null or (
             suggested_patch = $8 and edited_patch is null
             and validation_warnings is not distinct from $9 and baseline = $10
             and conflicted_at is null
           ))
        returning run_id, job_id, paperless_document_id, stage, suggested_patch, edited_patch
        "#,
    )
    .bind(review_id)
    .bind(status)
    .bind(&edited_patch)
    .bind(actor_id)
    .bind(resolution.as_ref().map(|value| &value.baseline))
    .bind(resolution.as_ref().map(|value| &value.expected_baseline))
    .bind(
        resolution
            .as_ref()
            .map(|value| value.expected_conflicted_at),
    )
    .bind(expected.map(|item| &item.suggested_patch))
    .bind(expected.map(|item| &item.validation_warnings))
    .bind(expected.map(|item| &item.baseline))
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        tx.rollback().await?;
        let exists: bool =
            sqlx::query_scalar("select exists (select 1 from review_items where id = $1)")
                .bind(review_id)
                .fetch_one(pool)
                .await?;
        return Err(if exists {
            ReviewDecisionError::NotPending
        } else {
            ReviewDecisionError::NotFound
        }
        .into());
    };

    // None only when the originating run was pruned by retention (terminal
    // runs only) — impossible for a still-pending review in practice, but
    // decoded defensively since migration 0041 made the column nullable.
    let run_id: Option<Uuid> = row.try_get("run_id")?;
    let job_id: Option<Uuid> = row.try_get("job_id")?;
    let document_id: i32 = row.try_get("paperless_document_id")?;
    let stage_text: String = row.try_get("stage")?;
    let suggested_patch: Value = row.try_get("suggested_patch")?;
    let stored_edited_patch: Option<Value> = row.try_get("edited_patch")?;

    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: format!("review.{status}"),
            actor_type: "user".to_owned(),
            actor_id: Some(actor_id.to_string()),
            run_id,
            job_id,
            paperless_document_id: Some(document_id),
            before: Some(suggested_patch),
            after: edited_patch.or(stored_edited_patch),
            metadata: Some(json!({ "review_id": review_id, "stage": stage_text, "conflict_resolved": resolution.is_some() })),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    if status == "rejected"
        && let Some(job_id) = job_id
    {
        finalize_review_aggregate_tx(
            &mut tx,
            job_id,
            review_id,
            "user",
            Some(actor_id.to_string()),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

fn apply_intent_from_row(row: PgRow) -> Result<ApplyIntentRecord> {
    Ok(ApplyIntentRecord {
        attempt_id: row.try_get("attempt_id")?,
        source: row.try_get("source")?,
        source_key: row.try_get("source_key")?,
        owner_type: row.try_get("owner_type")?,
        owner_id: row.try_get("owner_id")?,
        paperless_document_id: row.try_get("paperless_document_id")?,
        run_id: row.try_get("run_id")?,
        job_id: row.try_get("job_id")?,
        review_id: row.try_get("review_id")?,
        patch_hash: row.try_get("patch_hash")?,
        patch: row.try_get("patch")?,
        before: row.try_get("before_state")?,
        response: row.try_get("response_state")?,
        metadata: row.try_get("metadata")?,
        review_revert_status: row.try_get("review_revert_status")?,
        state: row.try_get("state")?,
        last_error: row.try_get("last_error")?,
        request_started_at: row.try_get("request_started_at")?,
        confirmed_at: row.try_get("confirmed_at")?,
        finalized_at: row.try_get("finalized_at")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

const APPLY_INTENT_COLUMNS: &str = r#"
    attempt_id, source, source_key, owner_type, owner_id,
    paperless_document_id, run_id, job_id, review_id, patch_hash, patch,
    before_state, response_state, metadata, review_revert_status, state,
    last_error, request_started_at, confirmed_at, finalized_at,
    created_at, updated_at
"#;

fn apply_audit_patch(patch: &Value) -> Value {
    let Some(source) = patch.as_object() else {
        return json!({ "redacted": true, "sha256": short_hash(&patch.to_string()) });
    };
    let mut audit = serde_json::Map::new();
    for (key, value) in source {
        match key.as_str() {
            "content" => {
                let text = value.as_str().unwrap_or_default();
                audit.insert(
                    key.clone(),
                    json!({
                        "redacted": true,
                        "sha256": short_hash(text),
                        "chars": text.chars().count()
                    }),
                );
            }
            "custom_fields" => {
                audit.insert(
                    key.clone(),
                    json!({
                        "redacted": true,
                        "sha256": short_hash(&value.to_string())
                    }),
                );
            }
            _ => {
                audit.insert(key.clone(), value.clone());
            }
        }
    }
    Value::Object(audit)
}

/// Persist the immutable intent for one logical Paperless PATCH. Repeating the
/// same source-key/hash pair returns its original attempt ID and state.
pub async fn prepare_apply_intent<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    input: &ApplyIntentInput,
) -> Result<ApplyIntentRecord> {
    if input.source.trim().is_empty()
        || input.source_key.trim().is_empty()
        || input.owner_id.trim().is_empty()
        || input.patch_hash.trim().is_empty()
        || !matches!(input.owner_type.as_str(), "user" | "worker")
        || input
            .review_revert_status
            .as_deref()
            .is_some_and(|status| !matches!(status, "pending" | "approved" | "edited"))
    {
        return Err(anyhow!("invalid Paperless apply intent"));
    }

    let mut tx = executor.begin().await?;
    let inserted = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"
        insert into paperless_apply_intents (
          source, source_key, owner_type, owner_id, paperless_document_id,
          run_id, job_id, review_id, patch_hash, patch, before_state,
          metadata, review_revert_status
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        on conflict (source_key, patch_hash) do nothing
        returning {APPLY_INTENT_COLUMNS}
        "#
    )))
    .bind(&input.source)
    .bind(&input.source_key)
    .bind(&input.owner_type)
    .bind(&input.owner_id)
    .bind(input.paperless_document_id)
    .bind(input.run_id)
    .bind(input.job_id)
    .bind(input.review_id)
    .bind(&input.patch_hash)
    .bind(&input.patch)
    .bind(&input.before)
    .bind(&input.metadata)
    .bind(&input.review_revert_status)
    .fetch_optional(&mut *tx)
    .await?;

    let (record, was_inserted) = if let Some(row) = inserted {
        (apply_intent_from_row(row)?, true)
    } else {
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "select {APPLY_INTENT_COLUMNS} from paperless_apply_intents where source_key = $1 and patch_hash = $2"
        )))
        .bind(&input.source_key)
        .bind(&input.patch_hash)
        .fetch_one(&mut *tx)
        .await?;
        let record = apply_intent_from_row(row)?;
        if record.metadata.get("archive_identity") != input.metadata.get("archive_identity") {
            return Err(ApplyArchiveMismatch.into());
        }
        if record.paperless_document_id != input.paperless_document_id
            || record.patch != input.patch
        {
            tx.rollback().await?;
            return Err(anyhow!("Paperless apply intent hash collision"));
        }
        if record.state == "failed" && record.finalized_at.is_some() {
            // A failed attempt proved (by 4xx or a post-error GET) that the
            // PATCH did not take effect, and finalization means its review was
            // already returned to a decidable state. A new decision for the
            // same patch may therefore start a fresh attempt instead of being
            // blocked forever by "already failed". #389
            let row = sqlx::query(sqlx::AssertSqlSafe(format!(
                r#"
                update paperless_apply_intents
                   set state = 'prepared', owner_type = $2, owner_id = $3, source = $9,
                       last_error = null,
                       run_id = $4, job_id = $5, before_state = $6, metadata = $7,
                       review_revert_status = $8, response_state = null,
                       request_started_at = null, confirmed_at = null,
                       finalized_at = null, updated_at = now()
                 where attempt_id = $1 and state = 'failed' and finalized_at is not null
                returning {APPLY_INTENT_COLUMNS}
                "#
            )))
            .bind(record.attempt_id)
            .bind(&input.owner_type)
            .bind(&input.owner_id)
            .bind(input.run_id)
            .bind(input.job_id)
            .bind(&input.before)
            .bind(&input.metadata)
            .bind(&input.review_revert_status)
            .bind(&input.source)
            .fetch_optional(&mut *tx)
            .await?;
            match row {
                Some(row) => (apply_intent_from_row(row)?, true),
                None => (record, false),
            }
        } else {
            (record, false)
        }
    };

    if was_inserted {
        // An apply can spend a long time reading Paperless before preparing
        // the intent. Renew only the claim we checked before those reads.
        // The row update also fences a stale sweep already waiting to reset it.
        if let Some(review_id) = input.review_id
            && let Some(claim) = input.metadata.get("apply_claim_id").and_then(Value::as_str)
        {
            let renewed = sqlx::query(
                "update review_items set reviewed_at = clock_timestamp()
                  where id = $1 and status = 'applying' and apply_claim_id::text = $2",
            )
            .bind(review_id)
            .bind(claim)
            .execute(&mut *tx)
            .await?;
            anyhow::ensure!(
                renewed.rows_affected() == 1,
                "review apply claim is no longer current"
            );
        }
        append_audit_tx(
            &mut tx,
            AuditEventInput {
                event_type: "document.patch_intent".to_owned(),
                actor_type: record.owner_type.clone(),
                actor_id: Some(record.owner_id.clone()),
                run_id: record.run_id,
                job_id: record.job_id,
                paperless_document_id: Some(record.paperless_document_id),
                before: record.before.clone(),
                after: Some(json!({
                    "attempt_id": record.attempt_id,
                    "patch_hash": record.patch_hash,
                    "source": record.source,
                    "state": "prepared"
                })),
                metadata: Some(json!({
                    "source_key": record.source_key,
                    "context": record.metadata
                })),
                outcome: "success".to_owned(),
                error_message: None,
                source_ip: None,
                user_agent: None,
            },
        )
        .await?;
    }
    tx.commit().await?;
    Ok(record)
}

pub async fn get_apply_intent<'a>(
    executor: impl sqlx::PgExecutor<'a>,
    attempt_id: Uuid,
) -> Result<Option<ApplyIntentRecord>> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {APPLY_INTENT_COLUMNS} from paperless_apply_intents where attempt_id = $1"
    )))
    .bind(attempt_id)
    .fetch_optional(executor)
    .await?;
    row.map(apply_intent_from_row).transpose()
}

/// Return the durable unfinished attempt for a logical caller. This lets a
/// reacquired job lease resume the original body even when a fresh Paperless
/// read would prune fields that were already applied.
pub async fn get_recoverable_apply_intent_by_source_key<'a>(
    executor: impl sqlx::PgExecutor<'a>,
    source_key: &str,
) -> Result<Option<ApplyIntentRecord>> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"
        select {APPLY_INTENT_COLUMNS}
          from paperless_apply_intents
         where source_key = $1
           and state in ('prepared', 'in_flight', 'confirmed', 'reconciled')
           and finalized_at is null
         order by created_at desc
         limit 1
        "#
    )))
    .bind(source_key)
    .fetch_optional(executor)
    .await?;
    row.map(apply_intent_from_row).transpose()
}

#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("automatic dispatch disabled before PATCH")]
pub struct AutomaticWriteDisabled {
    pub dry_run: bool,
}

#[derive(Debug, Clone, Copy)]
pub enum AutomaticWrite {
    PendingReview(Stage),
    Job {
        stage: Stage,
        workflow_managed: bool,
    },
}

impl AutomaticWrite {
    pub fn for_job(job: &JobRecord) -> Self {
        Self::Job {
            stage: job.stage,
            workflow_managed: job.payload["workflow_managed"] == true,
        }
    }

    /// Both the original dispatch and a resumed intent must apply the same
    /// rule. Jobs created before workflow tracking keep manual OCR semantics.
    pub fn from_metadata(source: &str, metadata: &Value) -> Result<Self> {
        let stage = metadata["stage"]
            .as_str()
            .context("missing automatic write stage")?
            .parse()?;
        match source {
            "autopilot_drain" => Ok(Self::PendingReview(stage)),
            "worker_auto" => Ok(Self::Job {
                stage,
                workflow_managed: metadata["workflow_managed"] == true,
            }),
            _ => Err(anyhow!("unknown automatic write source")),
        }
    }
}

/// A pause stops automatic selection and review draining. Explicitly queued
/// work can still run, subject to manual review and dry-run policy.
pub fn check_automatic_write(
    settings: &RuntimeSettings,
    archive: &str,
    write: AutomaticWrite,
) -> Result<()> {
    if settings.paperless.archive_identity().as_deref() != Some(archive) {
        return Err(ApplyArchiveMismatch.into());
    }
    let workflow = &settings.workflow;
    let permitted = match write {
        AutomaticWrite::PendingReview(stage) => {
            !workflow.paused && workflow.permits_job(stage, true)
        }
        AutomaticWrite::Job {
            stage,
            workflow_managed,
        } => workflow.permits_job(stage, workflow_managed),
    };
    if settings.workflow.dry_run
        || !settings.workflow.mode.auto_apply_validated_suggestions()
        || !permitted
    {
        return Err(AutomaticWriteDisabled {
            dry_run: settings.workflow.dry_run,
        }
        .into());
    }
    Ok(())
}

/// Re-read the mode after inference, catalog calls and document reads. Order
/// the final decision with settings updates in the same transaction as the
/// transition to in_flight. A dispatched request remains reconcilable.
pub async fn claim_apply_dispatch(
    connection: &mut DbConnection,
    intent: &ApplyIntentRecord,
    owner_id: &str,
    archive: &str,
) -> Result<bool> {
    let draining = intent.source == "autopilot_drain";
    if !(draining || intent.source == "worker_auto" && intent.job_id.is_some()) {
        return mark_apply_intent_in_flight(connection, intent.attempt_id, owner_id).await;
    }
    let mut tx = connection.begin().await?;
    let live = read_runtime_settings_tx(&mut tx).await?;
    let permission = AutomaticWrite::from_metadata(&intent.source, &intent.metadata)
        .and_then(|write| check_automatic_write(&live, archive, write));
    if let Err(error) = permission {
        if error.is::<AutomaticWriteDisabled>() {
            defer_automatic_apply(&mut *tx, intent.attempt_id, owner_id).await?;
        } else {
            fail_apply_intent(&mut *tx, intent.attempt_id, owner_id, &error.to_string()).await?;
        }
        tx.commit().await?;
        return Err(error);
    }
    let claimed = mark_apply_intent_in_flight(&mut *tx, intent.attempt_id, owner_id).await?;
    tx.commit().await?;
    Ok(claimed)
}

/// Claim a prepared attempt immediately before HTTP. A recovery worker may
/// take over a prepared intent because no request has started yet.
pub async fn mark_apply_intent_in_flight<'a>(
    executor: impl sqlx::PgExecutor<'a>,
    attempt_id: Uuid,
    owner_id: &str,
) -> Result<bool> {
    let updated = sqlx::query(
        r#"
        update paperless_apply_intents
           set state = 'in_flight', owner_id = $2,
               request_started_at = now(), updated_at = now()
         where attempt_id = $1 and state = 'prepared'
           and (review_id is null or metadata->>'apply_claim_id' is null or exists (
             select 1 from review_items r where r.id = paperless_apply_intents.review_id
               and r.status = 'applying'
               and r.apply_claim_id::text = paperless_apply_intents.metadata->>'apply_claim_id'
           ))
           and (source <> 'worker_auto' or job_id is null or exists (
             select 1 from jobs j where j.id = paperless_apply_intents.job_id
               and j.status = 'running' and j.lease_owner = $2 and j.lease_until > clock_timestamp()
               for update
           ))
        "#,
    )
    .bind(attempt_id)
    .bind(owner_id)
    .execute(executor)
    .await?;
    Ok(updated.rows_affected() == 1)
}

pub async fn mark_apply_intent_confirmed<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    owner_id: &str,
    response: Option<Value>,
    duration_ms: i64,
) -> Result<bool> {
    let mut tx = executor.begin().await?;
    let row = sqlx::query(
        r#"
        update paperless_apply_intents
           set state = 'confirmed', response_state = $3,
               confirmed_at = now(), updated_at = now(), last_error = null
         where attempt_id = $1 and owner_id = $2 and state = 'in_flight'
        returning source, source_key, owner_type, owner_id, run_id, job_id,
                  review_id, paperless_document_id, patch_hash, patch,
                  before_state, metadata
        "#,
    )
    .bind(attempt_id)
    .bind(owner_id)
    .bind(&response)
    .fetch_optional(&mut *tx)
    .await?;
    finish_successful_apply(
        tx,
        row,
        attempt_id,
        "document.patch_confirmed",
        Some(duration_ms),
        response.as_ref(),
    )
    .await
}

pub async fn reconcile_apply_intent<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    reconciled_by: &str,
    response: Option<Value>,
) -> Result<bool> {
    reconcile_apply_intent_with_duration(executor, attempt_id, reconciled_by, response, None).await
}

pub async fn reconcile_apply_intent_with_duration<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    reconciled_by: &str,
    response: Option<Value>,
    duration_ms: Option<i64>,
) -> Result<bool> {
    let mut tx = executor.begin().await?;
    let row = sqlx::query(
        r#"
        update paperless_apply_intents
           set state = 'reconciled', owner_id = $2, response_state = $3,
               confirmed_at = now(), updated_at = now(), last_error = null
         where attempt_id = $1 and state = 'in_flight'
        returning source, source_key, owner_type, owner_id, run_id, job_id,
                  paperless_document_id, patch_hash, patch, before_state, metadata
        "#,
    )
    .bind(attempt_id)
    .bind(reconciled_by)
    .bind(&response)
    .fetch_optional(&mut *tx)
    .await?;
    finish_successful_apply(
        tx,
        row,
        attempt_id,
        "document.patch_reconciled",
        duration_ms,
        response.as_ref(),
    )
    .await
}

/// A confirmed PATCH and a reconciliation after a lost response have the
/// same effect on the local index. The guarded state transition above
/// prevents a late retry from replacing a newer edit.
async fn finish_successful_apply(
    mut tx: Transaction<'_, Postgres>,
    row: Option<PgRow>,
    attempt_id: Uuid,
    event_type: &str,
    duration_ms: Option<i64>,
    response: Option<&Value>,
) -> Result<bool> {
    let Some(row) = row else {
        tx.rollback().await?;
        return Ok(false);
    };
    let document_id: i32 = row.try_get("paperless_document_id")?;
    let patch: Value = row.try_get("patch")?;
    let metadata: Value = row.try_get("metadata")?;
    let submitted = patch.get("content").and_then(Value::as_str);
    // resolve_review_patch can omit text identical to the current document.
    // For an OCR stage the returned document is still authoritative.
    if (submitted.is_some() || metadata.get("stage").and_then(Value::as_str) == Some("ocr"))
        && let Some(text) = response
            .and_then(|value| value.get("content"))
            .and_then(Value::as_str)
            .or(submitted)
    {
        index_accepted_ocr_tx(&mut tx, document_id, text).await?;
    }
    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: event_type.to_owned(),
            actor_type: row.try_get("owner_type")?,
            actor_id: Some(row.try_get("owner_id")?),
            run_id: row.try_get("run_id")?,
            job_id: row.try_get("job_id")?,
            paperless_document_id: Some(document_id),
            before: row.try_get("before_state")?,
            after: Some(apply_audit_patch(&patch)),
            metadata: Some(json!({
                "attempt_id": attempt_id,
                "patch_hash": row.try_get::<String, _>("patch_hash")?,
                "source": row.try_get::<String, _>("source")?,
                "source_key": row.try_get::<String, _>("source_key")?,
                "duration_ms": duration_ms,
                "context": metadata
            })),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    increment_metric_counter_tx(&mut tx, "apply_success_total", 1).await?;
    tx.commit().await?;
    Ok(true)
}

pub async fn fail_apply_intent<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    failed_by: &str,
    error: &str,
) -> Result<bool> {
    fail_apply_intent_with_duration(executor, attempt_id, failed_by, error, None).await
}

pub async fn fail_apply_intent_with_duration<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    failed_by: &str,
    error: &str,
    duration_ms: Option<i64>,
) -> Result<bool> {
    settle_unapplied_intent(executor, attempt_id, failed_by, error, duration_ms, false).await
}

/// A prepared write stopped by the operator never reached Paperless. Keep
/// the intent for audit without reporting a failed HTTP call. As with a
/// definitive non-write, only a new decision can prepare it again.
pub async fn defer_automatic_apply<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    owner_id: &str,
) -> Result<bool> {
    settle_unapplied_intent(
        executor,
        attempt_id,
        owner_id,
        "automatic dispatch disabled before PATCH",
        None,
        true,
    )
    .await
}

async fn settle_unapplied_intent<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    failed_by: &str,
    error: &str,
    duration_ms: Option<i64>,
    deferred: bool,
) -> Result<bool> {
    let mut tx = executor.begin().await?;
    let row = sqlx::query(
        r#"
        update paperless_apply_intents
           set state = 'failed', owner_id = $2, last_error = $3, updated_at = now(),
               metadata = case when $4 then metadata || '{"automatic_deferred":true}'::jsonb else metadata end,
               finalized_at = case when $4 and review_id is null then now() else finalized_at end
         where attempt_id = $1 and (state = 'prepared' or (not $4 and state = 'in_flight'))
        returning source, source_key, owner_type, owner_id, run_id, job_id,
                  paperless_document_id, patch_hash, patch, before_state, metadata
        "#,
    )
    .bind(attempt_id)
    .bind(failed_by)
    .bind(error)
    .bind(deferred)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        tx.rollback().await?;
        return Ok(false);
    };
    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: if deferred {
                "document.patch_deferred"
            } else {
                "document.patch_failed"
            }
            .to_owned(),
            actor_type: row.try_get("owner_type")?,
            actor_id: Some(row.try_get("owner_id")?),
            run_id: row.try_get("run_id")?,
            job_id: row.try_get("job_id")?,
            paperless_document_id: Some(row.try_get("paperless_document_id")?),
            before: row.try_get("before_state")?,
            after: Some(apply_audit_patch(&row.try_get("patch")?)),
            metadata: Some(json!({
                "attempt_id": attempt_id,
                "patch_hash": row.try_get::<String, _>("patch_hash")?,
                "source": row.try_get::<String, _>("source")?,
                "source_key": row.try_get::<String, _>("source_key")?,
                "duration_ms": duration_ms,
                "context": row.try_get::<Value, _>("metadata")?
            })),
            outcome: if deferred { "skipped" } else { "failed" }.to_owned(),
            error_message: (!deferred).then(|| error.to_owned()),
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    if !deferred {
        increment_metric_counter_tx(&mut tx, "apply_failure_total", 1).await?;
    }
    tx.commit().await?;
    Ok(true)
}

/// After a transient PATCH failure (5xx, network, timeout) whose follow-up GET
/// proved the document was not changed, return the attempt to `prepared` so
/// the owner (job retry or review recovery) may send the same body again
/// instead of the patch being blocked forever. Bounded by `max_retries`
/// (tracked in `metadata.transient_failures`); returns `false` once the budget
/// is exhausted, in which case the caller fails the intent terminally. #389
pub async fn release_transient_apply_intent<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    attempt_id: Uuid,
    owner_id: &str,
    error: &str,
    max_retries: i32,
) -> Result<bool> {
    let mut tx = executor.begin().await?;
    let row = sqlx::query(
        r#"
        update paperless_apply_intents
           set state = 'prepared', request_started_at = null, last_error = $3,
               metadata = jsonb_set(
                 metadata, '{transient_failures}',
                 to_jsonb(coalesce((metadata->>'transient_failures')::int, 0) + 1)
               ),
               updated_at = now()
         where attempt_id = $1 and owner_id = $2 and state = 'in_flight'
           and coalesce((metadata->>'transient_failures')::int, 0) < $4
        returning source, source_key, owner_type, owner_id, run_id, job_id,
                  paperless_document_id, patch_hash, patch, before_state, metadata
        "#,
    )
    .bind(attempt_id)
    .bind(owner_id)
    .bind(error)
    .bind(max_retries)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        tx.rollback().await?;
        return Ok(false);
    };
    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: "document.patch_retry_scheduled".to_owned(),
            actor_type: row.try_get("owner_type")?,
            actor_id: Some(row.try_get("owner_id")?),
            run_id: row.try_get("run_id")?,
            job_id: row.try_get("job_id")?,
            paperless_document_id: Some(row.try_get("paperless_document_id")?),
            before: row.try_get("before_state")?,
            after: Some(apply_audit_patch(&row.try_get("patch")?)),
            metadata: Some(json!({
                "attempt_id": attempt_id,
                "patch_hash": row.try_get::<String, _>("patch_hash")?,
                "source": row.try_get::<String, _>("source")?,
                "source_key": row.try_get::<String, _>("source_key")?,
                "context": row.try_get::<Value, _>("metadata")?
            })),
            outcome: "failed".to_owned(),
            error_message: Some(error.to_owned()),
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    increment_metric_counter_tx(&mut tx, "apply_failure_total", 1).await?;
    tx.commit().await?;
    Ok(true)
}

pub async fn finalize_apply_intent<'a>(
    executor: impl sqlx::PgExecutor<'a>,
    attempt_id: Uuid,
) -> Result<bool> {
    let updated = sqlx::query(
        r#"
        update paperless_apply_intents
           set state = 'finalized', finalized_at = now(), updated_at = now()
         where attempt_id = $1 and state in ('confirmed', 'reconciled')
        "#,
    )
    .bind(attempt_id)
    .execute(executor)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// Mark a failed intent as locally settled without making it look successful.
/// Keeping `state = 'failed'` ensures the same source key/hash cannot later be
/// mistaken for an already-applied request.
pub async fn finalize_failed_apply_intent<'a>(
    executor: impl sqlx::PgExecutor<'a>,
    attempt_id: Uuid,
) -> Result<bool> {
    let updated = sqlx::query(
        r#"
        update paperless_apply_intents
           set finalized_at = now(), updated_at = now()
         where attempt_id = $1 and state = 'failed' and finalized_at is null
        "#,
    )
    .bind(attempt_id)
    .execute(executor)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// Settle every failed, not yet finalized intent of a review after the caller
/// already returned the review to a decidable status. A finalized failed
/// intent may be re-prepared by a later decision for the same patch. #389
pub async fn finalize_failed_review_apply_intents(pool: &DbPool, review_id: Uuid) -> Result<u64> {
    let updated = sqlx::query(
        r#"
        update paperless_apply_intents
           set finalized_at = now(), updated_at = now()
         where review_id = $1 and state = 'failed' and finalized_at is null
        "#,
    )
    .bind(review_id)
    .execute(pool)
    .await?;
    Ok(updated.rows_affected())
}

/// Whether reverting an `applying` review would make an ambiguous Paperless
/// side effect blindly retryable. On lookup errors callers should fail closed
/// and leave the review in `applying` for the recovery worker.
pub async fn review_has_nonterminal_apply_intent(pool: &DbPool, review_id: Uuid) -> Result<bool> {
    sqlx::query_scalar(
        r#"
        select exists (
          select 1
            from paperless_apply_intents
           where review_id = $1
             and state in ('prepared', 'in_flight', 'confirmed', 'reconciled')
             and finalized_at is null
        )
        "#,
    )
    .bind(review_id)
    .fetch_one(pool)
    .await
    .map_err(Into::into)
}

pub async fn get_review_status<'a>(
    executor: impl sqlx::PgExecutor<'a>,
    review_id: Uuid,
) -> Result<Option<String>> {
    sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_optional(executor)
        .await
        .map_err(Into::into)
}

/// Recovery candidates, not an execution claim. Callers must acquire the
/// source's [`ApplySourceLock`] and re-read its state before acting (#452).
pub async fn list_recoverable_review_apply_intents(
    pool: &DbPool,
    limit: i64,
) -> Result<Vec<ApplyIntentRecord>> {
    list_review_apply_intents_for_archive(pool, limit, None).await
}

pub async fn list_recoverable_review_apply_intents_for_archive(
    pool: &DbPool,
    limit: i64,
    archive: &str,
) -> Result<Vec<ApplyIntentRecord>> {
    list_review_apply_intents_for_archive(pool, limit, Some(archive)).await
}

async fn list_review_apply_intents_for_archive(
    pool: &DbPool,
    limit: i64,
    archive: Option<&str>,
) -> Result<Vec<ApplyIntentRecord>> {
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"
        select {APPLY_INTENT_COLUMNS}
          from paperless_apply_intents candidate
         where candidate.review_id is not null
           and ($2::text is null or candidate.metadata->>'archive_identity' = $2)
           and candidate.state in ('prepared', 'in_flight', 'confirmed', 'reconciled', 'failed')
           and candidate.finalized_at is null
           and not exists (
             select 1
               from paperless_apply_intents newer
              where newer.review_id = candidate.review_id
                and newer.finalized_at is null
                and newer.created_at > candidate.created_at
           )
         order by candidate.created_at asc
         limit $1
        "#
    )))
    .bind(limit.clamp(1, 1000))
    .bind(archive)
    .fetch_all(pool)
    .await?;
    rows.into_iter().map(apply_intent_from_row).collect()
}

pub async fn ensure_review_claim(
    connection: &mut DbConnection,
    review_id: Uuid,
    metadata: &Value,
) -> Result<()> {
    let current: bool = sqlx::query_scalar(
        "select exists(select 1 from review_items
          where id = $1 and status = 'applying'
            and apply_claim_id::text is not distinct from $2)",
    )
    .bind(review_id)
    .bind(metadata.get("apply_claim_id").and_then(Value::as_str))
    .fetch_one(connection)
    .await?;
    anyhow::ensure!(current, "review apply claim is no longer current");
    Ok(())
}

pub async fn review_has_siblings(pool: &DbPool, review: &ReviewItemRecord) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "select exists(select 1 from review_items where job_id = $1 and id <> $2)",
    )
    .bind(review.job_id)
    .bind(review.id)
    .fetch_one(pool)
    .await?)
}

/// Release only this generation, after checking the durable intent in the same
/// transaction. Recovery and the original caller can race to do this safely.
pub async fn release_review_claim<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    review_id: Uuid,
    claim: Option<Uuid>,
    revert_to: &str,
    failed_attempt: Option<Uuid>,
    conflict_fields: Option<&[String]>,
) -> Result<bool> {
    let target = review_revert_target(revert_to)?;
    let mut tx = executor.begin().await?;
    let current =
        sqlx::query("select status, apply_claim_id from review_items where id = $1 for update")
            .bind(review_id)
            .fetch_one(&mut *tx)
            .await?;
    if let Some(attempt) = failed_attempt {
        // A failed row can be re-prepared in place under the same attempt id.
        let changed = sqlx::query(
            "update paperless_apply_intents set finalized_at = now(), updated_at = now()
              where attempt_id = $1 and review_id = $2 and state = 'failed'
                and finalized_at is null
                and (metadata->>'apply_claim_id') is not distinct from $3",
        )
        .bind(attempt)
        .bind(review_id)
        .bind(claim.map(|id| id.to_string()))
        .execute(&mut *tx)
        .await?;
        if changed.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(false);
        }
    }
    if current.try_get::<String, _>("status")? != "applying"
        || current.try_get::<Option<Uuid>, _>("apply_claim_id")? != claim
    {
        tx.commit().await?;
        return Ok(false);
    }
    let active: bool = sqlx::query_scalar(
        "select exists(select 1 from paperless_apply_intents
          where review_id = $1 and state in ('prepared','in_flight','confirmed','reconciled')
            and finalized_at is null)",
    )
    .bind(review_id)
    .fetch_one(&mut *tx)
    .await?;
    if active {
        tx.commit().await?;
        return Ok(false);
    }
    let fields = conflict_fields.map(|fields| json!(fields));
    let changed =
        revert_review_from_applying_tx(&mut tx, review_id, target, fields.as_ref()).await?;
    sqlx::query(
        "update paperless_apply_intents set finalized_at = now(), updated_at = now()
          where review_id = $1 and state = 'failed' and finalized_at is null
            and (metadata->>'apply_claim_id') is not distinct from $2",
    )
    .bind(review_id)
    .bind(claim.map(|id| id.to_string()))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(changed.is_some())
}

/// Atomically claim an approved/edited review item for application by moving
/// it to the intermediate `applying` status, returning the record with its
/// *prior* status (so a failed apply can revert precisely). Returns `None`
/// when no row is in an applyable status — i.e. another apply (a second
/// operator, or the autopilot drain) already owns it. This is the fence that
/// prevents a document being PATCHed to Paperless twice. #253.
pub async fn claim_review_for_apply(
    pool: &DbPool,
    review_id: Uuid,
) -> Result<Option<ReviewItemRecord>> {
    let row = sqlx::query(
        r#"
        with prev as (
          select status from review_items where id = $1
        )
        update review_items
           -- Re-stamp reviewed_at so the stale-applying recovery sweep (which
           -- keys its 300s timer off reviewed_at) measures from the claim, not
           -- the original approval — otherwise a slow apply could be reverted
           -- mid-flight and double-applied. #295
           set status = 'applying', reviewed_at = now(), apply_claim_id = uuidv7()
         where id = $1 and status in ('approved', 'edited')
        returning id, apply_claim_id, run_id, job_id, paperless_document_id, stage,
                  (select status from prev) as status,
                  suggested_patch, edited_patch, baseline,
                  conflict_fields, conflicted_at, validation_warnings, created_at
        "#,
    )
    .bind(review_id)
    .fetch_optional(pool)
    .await?;

    row.map(|row| {
        let stage: String = row.try_get("stage")?;
        Ok(ReviewItemRecord {
            apply_claim_id: row.try_get("apply_claim_id")?,
            id: row.try_get("id")?,
            run_id: row.try_get("run_id")?,
            job_id: row.try_get("job_id")?,
            paperless_document_id: row.try_get("paperless_document_id")?,
            stage: stage.parse()?,
            status: row.try_get("status")?,
            suggested_patch: row.try_get("suggested_patch")?,
            edited_patch: row.try_get("edited_patch")?,
            baseline: row.try_get("baseline")?,
            conflict_fields: row.try_get("conflict_fields")?,
            conflicted_at: row.try_get("conflicted_at")?,
            validation_warnings: row.try_get("validation_warnings")?,
            debug_context: None,
            paperless_title: None,
            created_at: row.try_get("created_at")?,
        })
    })
    .transpose()
}

/// Finalize the shared job only after every sibling review is terminal.
///
/// The job row is the aggregate lock. Concurrent last decisions serialize on
/// it; after the first transaction commits, the waiter observes the complete
/// sibling set and performs the single conditional job transition.
async fn finalize_review_aggregate_tx(
    tx: &mut Transaction<'_, Postgres>,
    job_id: Uuid,
    triggering_review_id: Uuid,
    actor_type: &str,
    actor_id: Option<String>,
) -> Result<bool> {
    let Some(job) = sqlx::query(
        r#"
        select run_id, paperless_document_id, stage, status
          from jobs
         where id = $1
         for update
        "#,
    )
    .bind(job_id)
    .fetch_optional(&mut **tx)
    .await?
    else {
        return Ok(false);
    };
    let job_status: String = job.try_get("status")?;
    if job_status != "waiting_review" {
        return Ok(false);
    }

    let counts = sqlx::query(
        r#"
        select count(*)::bigint as total,
               count(*) filter (where status in ('applied', 'rejected'))::bigint as terminal,
               count(*) filter (where status = 'applied')::bigint as applied,
               count(*) filter (where status = 'rejected')::bigint as rejected
          from review_items
         where job_id = $1
        "#,
    )
    .bind(job_id)
    .fetch_one(&mut **tx)
    .await?;
    let total: i64 = counts.try_get("total")?;
    let terminal: i64 = counts.try_get("terminal")?;
    let applied: i64 = counts.try_get("applied")?;
    let rejected: i64 = counts.try_get("rejected")?;
    if total == 0 || terminal != total {
        return Ok(false);
    }

    let run_id: Uuid = job.try_get("run_id")?;
    let document_id: i32 = job.try_get("paperless_document_id")?;
    let stage_text: String = job.try_get("stage")?;
    let stage: Stage = stage_text.parse()?;
    let aggregate_status = if applied > 0 {
        "succeeded"
    } else {
        "cancelled"
    };
    let updated = sqlx::query(
        r#"
        update jobs
           set status = $2,
               lease_owner = null,
               lease_until = null,
               updated_at = now()
         where id = $1 and status = 'waiting_review'
        "#,
    )
    .bind(job_id)
    .bind(aggregate_status)
    .execute(&mut **tx)
    .await?;
    if updated.rows_affected() == 0 {
        return Ok(false);
    }

    if applied == 0 {
        set_inventory_stage_status_tx(
            tx,
            document_id,
            stage,
            "rejected",
            None,
            false,
            Some(run_id),
        )
        .await?;
        cancel_active_run_jobs_tx(tx, run_id, None).await?;
        transition_run_tx(tx, run_id, RunTransition::Rejected, None).await?;
        // `set_inventory_stage_status_tx` just pointed `last_run_id` at this
        // run, so the guarded mirror always reaches the row. #410/#414
        mirror_run_status_tx(tx, &[run_id], None).await?;
    } else {
        set_inventory_stage_status_tx(
            tx,
            document_id,
            stage,
            "succeeded",
            None,
            false,
            Some(run_id),
        )
        .await?;
        settle_run_after_stage_tx(tx, run_id).await?;
        if total > 1 {
            // The last sibling can be a rejection. Only the aggregate knows
            // whether this stage ever applied a patch.
            sqlx::query(
                "insert into workflow_tag_updates(job_id, outcome, archive_identity)
                 select job_id, 'completed', baseline->>'archive_identity'
                   from review_items where job_id = $1 and status = 'applied'
                  order by id limit 1 on conflict (job_id) do nothing",
            )
            .bind(job_id)
            .execute(&mut **tx)
            .await?;
        }
    }

    append_audit_tx(
        tx,
        AuditEventInput {
            event_type: "review.aggregate_finalized".to_owned(),
            actor_type: actor_type.to_owned(),
            actor_id,
            run_id: Some(run_id),
            job_id: Some(job_id),
            paperless_document_id: Some(document_id),
            before: Some(json!({ "status": "waiting_review" })),
            after: Some(json!({
                "status": aggregate_status,
                "total": total,
                "applied": applied,
                "rejected": rejected
            })),
            metadata: Some(json!({
                "stage": stage,
                "triggering_review_id": triggering_review_id
            })),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    Ok(true)
}

pub async fn mark_review_applied<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    review_id: Uuid,
    actor_id: Uuid,
) -> Result<()> {
    settle_review_applied(executor, review_id, Some(actor_id)).await
}

/// [`ReviewTransition::Applied`] for both apply owners: a human apply
/// (`actor_id = Some`, audited as the user) and the autopilot drain
/// (`None`, audited as the worker with `trigger = "autopilot_drain"`).
/// Gated on `applying`: the caller claimed the row before patching
/// Paperless, so the terminal transition is only valid from that owned
/// state; a missing row means another actor already finished it. #253, #439
async fn settle_review_applied<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    review_id: Uuid,
    actor_id: Option<Uuid>,
) -> Result<()> {
    let mut tx = executor.begin().await?;
    let Some(row) = sqlx::query(
        r#"
        update review_items
           set status = 'applied',
               reviewed_by = coalesce(reviewed_by, $2),
               reviewed_at = coalesce(reviewed_at, now()),
               conflict_fields = '[]'::jsonb,
               conflicted_at = null
         where id = $1 and status = 'applying'
        returning run_id, job_id, paperless_document_id, stage
        "#,
    )
    .bind(review_id)
    .bind(actor_id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        let status = get_review_status(&mut *tx, review_id).await?;
        tx.rollback().await?;
        anyhow::ensure!(
            status.as_deref() == Some("applied"),
            "review claim no longer active"
        );
        return Ok(());
    };

    let job_id: Option<Uuid> = row.try_get("job_id")?;
    let stage: Stage = row.try_get::<String, _>("stage")?.parse()?;
    let document_id: i32 = row.try_get("paperless_document_id")?;
    // None only when the originating run was pruned by retention (terminal
    // runs only) — decoded defensively since migration 0041 made the column
    // nullable; the run-progress block below is skipped without a run.
    let run_id: Option<Uuid> = row.try_get("run_id")?;
    let (actor_type, actor, metadata) = match actor_id {
        Some(actor_id) => (
            "user",
            Some(actor_id.to_string()),
            json!({ "stage": stage }),
        ),
        None => (
            "worker",
            None,
            json!({ "stage": stage, "trigger": "autopilot_drain" }),
        ),
    };
    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: "review.applied".to_owned(),
            actor_type: actor_type.to_owned(),
            actor_id: actor.clone(),
            run_id,
            job_id,
            paperless_document_id: Some(document_id),
            before: None,
            after: Some(json!({ "review_id": review_id })),
            metadata: Some(metadata),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    if let Some(job_id) = job_id {
        finalize_review_aggregate_tx(&mut tx, job_id, review_id, actor_type, actor).await?;
    }
    tx.commit().await?;
    Ok(())
}

// Preview, list and claim use the same predicate. $1 is the active archive
// and $2 is the set of enabled stages. Filter before the per-tick limit.
macro_rules! drain_eligibility {
    () => {
        r#"status = 'pending'
           and baseline->>'archive_identity' = $1
           and stage = any($2::text[])
           and edited_patch is null
           and conflicted_at is null
           and not exists (
             select 1 from jobs j where j.id = review_items.job_id
               and j.payload ? 'retry_overrides'
           )
           and case
             when validation_warnings is null or jsonb_typeof(validation_warnings) = 'null' then true
             when jsonb_typeof(validation_warnings) = 'array' then not exists (
               select 1 from jsonb_array_elements(validation_warnings) as warning(value)
                where jsonb_typeof(warning.value) = 'object'
                   or warning.value #>> '{}' in ('EmptyOutput', 'InvalidTitle')
             )
             else false
           end
           and not exists (
             select 1 from paperless_apply_intents pai
              where pai.review_id = review_items.id and pai.state = 'failed'
                and (pai.metadata->>'automatic_deferred') is distinct from 'true'
           )"#
    };
}

/// A drain claims one proposal at a time. Keep the initial queue light, so
/// hundreds of OCR bodies need not be loaded twice or held during HTTP.
pub struct DrainCandidate {
    pub id: Uuid,
    pub paperless_document_id: i32,
}

fn drain_stages(enabled: &[Stage]) -> Vec<String> {
    Stage::business_sequence(enabled)
        .iter()
        .map(ToString::to_string)
        .collect()
}

/// Count pending suggestions and distinct documents, including multiple
/// independently reviewable fields of one document. This is a snapshot,
/// not a reservation or a guarantee that the remote baseline still matches.
pub async fn autopilot_review_counts(
    pool: &DbPool,
    archive: &str,
    enabled: &[Stage],
) -> Result<(i64, i64)> {
    Ok(sqlx::query_as(concat!(
        "select count(*), count(distinct paperless_document_id) from review_items where ",
        drain_eligibility!(),
    ))
    .bind(archive)
    .bind(drain_stages(enabled))
    .fetch_one(pool)
    .await?)
}

/// Oldest eligible reviews first. Full proposals and the baseline are fetched
/// only when the worker claims the item, rechecking its current eligibility.
pub async fn list_pending_review_items_for_autopilot_drain(
    pool: &DbPool,
    archive: &str,
    enabled: &[Stage],
    limit: i64,
) -> Result<Vec<DrainCandidate>> {
    sqlx::query(concat!(
        "select id, paperless_document_id from review_items where ",
        drain_eligibility!(),
        " order by created_at asc, id asc limit $3",
    ))
    .bind(archive)
    .bind(drain_stages(enabled))
    .bind(limit)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| {
        Ok(DrainCandidate {
            id: row.try_get("id")?,
            paperless_document_id: row.try_get("paperless_document_id")?,
        })
    })
    .collect()
}
/// For each document, the finish time of its most recent pipeline run when
/// that run is terminal (`succeeded`, `rejected`, `failed`, `cancelled`).
/// Documents whose latest run is still active, or that never had a run, are
/// absent from the map. The trigger poller uses this to skip documents whose
/// trigger tag survived a terminal run without any later Paperless change,
/// so a trigger tag that could not be removed (dry-run, Paperless error,
/// review rejected) no longer requeues the document every poll (#400).
pub async fn latest_terminal_run_finished_at(
    pool: &DbPool,
    paperless_document_ids: &[i32],
) -> Result<HashMap<i32, Timestamp>> {
    if paperless_document_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(concat!(
        r#"
        select paperless_document_id, finished_at
          from (
            select distinct on (paperless_document_id)
                   paperless_document_id, status,
                   coalesce(finished_at, updated_at) as finished_at
              from pipeline_runs
             where paperless_document_id = any($1)
             order by paperless_document_id, created_at desc, id desc
          ) latest
         where status in ("#,
        sql_terminal_run_statuses!(),
        r#")
        "#
    ))
    .bind(paperless_document_ids)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| {
            Ok((
                row.try_get("paperless_document_id")?,
                row.try_get("finished_at")?,
            ))
        })
        .collect()
}

/// Tag ids that Archivist itself added to a document through a landed
/// Paperless apply (`patch.tags` minus the recorded `before_state.tags`),
/// excluding workflow tags. This is the "AI-managed" set that the
/// `replace_ai_managed` tag strategy may replace (#411). Intents pruned by
/// retention are forgotten, which errs on the side of keeping tags.
pub async fn ai_managed_tag_ids_for_document(
    pool: &DbPool,
    paperless_document_id: i32,
) -> Result<Vec<i32>> {
    let rows = sqlx::query(
        r#"
        select distinct (added.value)::integer as tag_id
          from paperless_apply_intents intent
          cross join lateral jsonb_array_elements(intent.patch -> 'tags') as added(value)
         where intent.paperless_document_id = $1
           and intent.state in ('confirmed', 'reconciled', 'finalized')
           and jsonb_typeof(intent.patch -> 'tags') = 'array'
           and jsonb_typeof(intent.before_state -> 'tags') = 'array'
           and jsonb_typeof(added.value) = 'number'
           and not (intent.before_state -> 'tags') @> jsonb_build_array(added.value)
           and not exists (
             select 1 from paperless_tags tag
              where tag.id = (added.value)::integer
                and tag.is_workflow
           )
         order by tag_id
        "#,
    )
    .bind(paperless_document_id)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| row.try_get("tag_id").context("ai-managed tag id"))
        .collect()
}

/// `(id, name, is_workflow)` for the given tag ids from the local Paperless
/// tag mirror. Ids missing from the mirror are simply absent.
pub async fn tag_catalog_entries_for_ids(
    pool: &DbPool,
    ids: &[i32],
) -> Result<Vec<(i32, String, bool)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "select id, name, is_workflow from paperless_tags where id = any($1) order by id",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| {
            Ok((
                row.try_get("id")?,
                row.try_get("name")?,
                row.try_get("is_workflow")?,
            ))
        })
        .collect()
}

/// Atomically claim a pending review item for autopilot drain.
///
/// Flips the row from `pending` → `applying` and stamps a `review.approved`
/// audit event with `actor_type = "worker"` and `trigger = "autopilot_drain"`
/// in the metadata so post-hoc analysis can distinguish these from
/// human-initiated approvals. Returns the claimed record when the transition
/// succeeded, or `Ok(None)` if the row was no longer pending (raced by a
/// human reviewer or another worker tick).
pub async fn claim_pending_review_for_autopilot_drain(
    pool: &DbPool,
    archive: &str,
    review_id: Uuid,
) -> Result<Option<ReviewItemRecord>> {
    let mut tx = pool.begin().await?;
    let live = read_runtime_settings_tx(&mut tx).await?;
    // Claim straight into `applying` (not `approved`): the drain is about to
    // PATCH Paperless, so the row must be in the owned state that blocks a
    // concurrent human apply from patching the same document. #253.
    let Some(row) = sqlx::query(concat!(
        r#"
        update review_items
           set status = 'applying', apply_claim_id = uuidv7(),
               reviewed_at = now()
         where id = $3 and "#,
        drain_eligibility!(),
        r#"
        returning id, apply_claim_id, run_id, job_id, paperless_document_id, stage, status,
                  suggested_patch, edited_patch, baseline,
                  conflict_fields, conflicted_at, validation_warnings, created_at
        "#,
    ))
    .bind(archive)
    .bind(drain_stages(&live.workflow.enabled_stages))
    .bind(review_id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        tx.rollback().await?;
        return Ok(None);
    };

    let stage_text: String = row.try_get("stage")?;
    let stage: Stage = stage_text.parse()?;
    let record = ReviewItemRecord {
        apply_claim_id: row.try_get("apply_claim_id")?,
        id: row.try_get("id")?,
        run_id: row.try_get("run_id")?,
        job_id: row.try_get("job_id")?,
        paperless_document_id: row.try_get("paperless_document_id")?,
        stage,
        status: row.try_get("status")?,
        suggested_patch: row.try_get("suggested_patch")?,
        edited_patch: row.try_get("edited_patch")?,
        baseline: row.try_get("baseline")?,
        conflict_fields: row.try_get("conflict_fields")?,
        conflicted_at: row.try_get("conflicted_at")?,
        validation_warnings: row.try_get("validation_warnings")?,
        debug_context: None,
        paperless_title: None,
        created_at: row.try_get("created_at")?,
    };

    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: "review.approved".to_owned(),
            actor_type: "worker".to_owned(),
            actor_id: None,
            run_id: record.run_id,
            job_id: record.job_id,
            paperless_document_id: Some(record.paperless_document_id),
            before: Some(record.suggested_patch.clone()),
            after: record.edited_patch.clone(),
            metadata: Some(json!({
                "review_id": record.id,
                "stage": stage_text,
                "trigger": "autopilot_drain"
            })),
            outcome: "success".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Some(record))
}

/// Mark a review_item as applied via the autopilot drain: the worker-actor
/// variant of [`mark_review_applied`] (same transition, `trigger =
/// "autopilot_drain"` audit metadata).
pub async fn mark_review_auto_applied<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    review_id: Uuid,
) -> Result<()> {
    settle_review_applied(executor, review_id, None).await
}

/// Record a field-level optimistic-concurrency conflict without exposing the
/// document values. The review returns to a retryable state while its shared
/// job, run, and inventory deliberately remain `waiting_review`.
pub async fn mark_review_apply_conflict(
    pool: &DbPool,
    review_id: Uuid,
    to_status: &str,
    fields: &[String],
    actor_type: &str,
    actor_id: Option<String>,
) -> Result<bool> {
    mark_claim_conflict(
        pool, review_id, to_status, fields, actor_type, actor_id, None,
    )
    .await
}

pub async fn mark_claim_conflict(
    pool: &DbPool,
    review_id: Uuid,
    to_status: &str,
    fields: &[String],
    actor_type: &str,
    actor_id: Option<String>,
    claim: Option<Uuid>,
) -> Result<bool> {
    let to = review_revert_target(to_status)?;
    let mut fields = fields.to_vec();
    fields.sort();
    fields.dedup();
    let mut tx = pool.begin().await?;
    if let Some(claim) = claim {
        let found = sqlx::query_scalar::<_, Uuid>(
            "select id from review_items where id = $1 and apply_claim_id = $2 for update",
        )
        .bind(review_id)
        .bind(claim)
        .fetch_optional(&mut *tx)
        .await?;
        if found.is_none() {
            tx.rollback().await?;
            return Ok(false);
        }
    }
    let Some(row) =
        revert_review_from_applying_tx(&mut tx, review_id, to, Some(&json!(fields))).await?
    else {
        tx.rollback().await?;
        return Ok(false);
    };

    let run_id: Option<Uuid> = row.try_get("run_id")?;
    let job_id: Option<Uuid> = row.try_get("job_id")?;
    let document_id: i32 = row.try_get("paperless_document_id")?;
    let stage: String = row.try_get("stage")?;
    append_audit_tx(
        &mut tx,
        AuditEventInput {
            event_type: "review.apply_conflict".to_owned(),
            actor_type: actor_type.to_owned(),
            actor_id,
            run_id,
            job_id,
            paperless_document_id: Some(document_id),
            before: None,
            after: None,
            metadata: Some(json!({
                "review_id": review_id,
                "fields": fields
            })),
            outcome: "failed".to_owned(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await?;
    tracing::warn!(
        %review_id,
        paperless_document_id = document_id,
        %stage,
        "review apply stopped by optimistic-concurrency conflict"
    );
    tx.commit().await?;
    Ok(true)
}

/// Release an apply claim after the Paperless PATCH failed: move the row
/// from `applying` back to `to_status` so it can be retried. The single
/// revert for the human apply (API), the autopilot drain (worker) and the
/// intent recovery (`archivist-apply`); conflicts use
/// [`mark_review_apply_conflict`], which shares the same transition. The API
/// and the drain revert to `pending` (#388); `approved`/`edited` remain
/// accepted for legacy intents persisted with that revert status. #253, #439
pub async fn revert_review_from_applying<'a>(
    executor: impl sqlx::Acquire<'a, Database = Postgres>,
    review_id: Uuid,
    to_status: &str,
) -> Result<()> {
    let to = review_revert_target(to_status)?;
    let mut tx = executor.begin().await?;
    revert_review_from_applying_tx(&mut tx, review_id, to, None).await?;
    tx.commit().await?;
    Ok(())
}
