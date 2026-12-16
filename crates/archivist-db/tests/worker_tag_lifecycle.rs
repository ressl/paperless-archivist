//! DB-required integration tests for the worker tag / review lifecycle:
//! * #403 — the autopilot drain never picks review items with hard
//!   validation errors;
//! * #400 — the trigger poller's "latest terminal run" lookup;
//! * #411 — the AI-managed tag set used by `replace_ai_managed`.
//!
//! Run locally with `DATABASE_URL=postgres://... cargo test -p archivist-db -- --ignored`.

use archivist_core::{ProcessingMode, Stage};
use archivist_db::{
    DbPool, PaperlessTrigger, ai_managed_tag_ids_for_document, claim_jobs, connect,
    create_review_item, create_run_with_jobs_with_priority, latest_terminal_run_finished_at,
    list_pending_review_items_for_autopilot_drain, migrate, publish_trigger_scan,
    schedule_pending_triggers, tag_catalog_entries_for_ids, trigger_cursor,
};
use serde_json::json;
use sqlx::Executor;

async fn fresh_pool() -> Option<DbPool> {
    let url = std::env::var("DATABASE_URL").ok()?;
    let pool = connect(&url, 10).await.expect("connect test database");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(
        r#"
        truncate document_inventory, jobs, pipeline_runs, review_items, audit_events,
                 paperless_apply_intents, paperless_tags restart identity cascade;
        "#,
    )
    .await
    .expect("truncate test tables");
    Some(pool)
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn archive_filter_precedes_drain_limit_and_matches_the_preview() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    pool.execute(
        r#"insert into review_items
           (paperless_document_id, stage, status, suggested_patch, baseline, validation_warnings, created_at)
           values
           (90, 'metadata', 'pending', '{}', '{"archive_identity":"previous"}', '[]', now() - interval '5 days'),
           (91, 'metadata', 'pending', '{}', '{}', '[]', now() - interval '4 days'),
           (92, 'metadata', 'pending', '{}', '{"archive_identity":"current"}', '["InvalidTitle"]', now() - interval '3 days'),
           (93, 'metadata', 'pending', '{}', '{"archive_identity":"current"}', '[]', now() - interval '2 days'),
           (93, 'metadata', 'pending', '{}', '{"archive_identity":"current"}', '[]', now() - interval '1 day'),
           (94, 'ocr', 'pending', '{}', '{"archive_identity":"current"}', '[]', now())"#,
    ).await.unwrap();
    let stages = Stage::all_business_stages();
    let ocr_only =
        list_pending_review_items_for_autopilot_drain(&pool, "current", &[Stage::Ocr], 1)
            .await
            .unwrap();
    assert_eq!(ocr_only.len(), 1);
    assert_eq!(ocr_only[0].paperless_document_id, 94);
    assert_eq!(
        archivist_db::autopilot_review_counts(&pool, "current", &[Stage::Metadata])
            .await
            .unwrap(),
        (2, 1)
    );
    assert_eq!(
        archivist_db::autopilot_review_counts(&pool, "current", &[])
            .await
            .unwrap(),
        (0, 0)
    );
    let oldest = list_pending_review_items_for_autopilot_drain(&pool, "current", &stages, 1)
        .await
        .unwrap();
    assert_eq!(oldest.len(), 1);
    assert_eq!(oldest[0].paperless_document_id, 93);
    // The operator disables metadata after the list was fetched. An earlier
    // candidate must stay pending until it can be reviewed or re-enabled.
    let mut live = archivist_core::RuntimeSettings::default();
    live.workflow.enabled_stages = vec![Stage::Ocr];
    sqlx::query(
        "insert into settings (key,value) values ('runtime',$1)
                 on conflict (key) do update set value=excluded.value",
    )
    .bind(json!(live))
    .execute(&pool)
    .await
    .unwrap();
    assert!(
        archivist_db::claim_pending_review_for_autopilot_drain(&pool, "current", oldest[0].id)
            .await
            .unwrap()
            .is_none()
    );
    pool.execute("delete from settings where key='runtime'")
        .await
        .unwrap();
    assert_eq!(
        archivist_db::autopilot_review_counts(&pool, "current", &stages)
            .await
            .unwrap(),
        (3, 2)
    );
    assert!(
        archivist_db::claim_pending_review_for_autopilot_drain(&pool, "previous", oldest[0].id)
            .await
            .unwrap()
            .is_none()
    );
    let claimed =
        archivist_db::claim_pending_review_for_autopilot_drain(&pool, "current", oldest[0].id)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(claimed.id, oldest[0].id);
    assert_eq!(
        archivist_db::autopilot_review_counts(&pool, "current", &stages)
            .await
            .unwrap(),
        (2, 2)
    );
    assert_eq!(
        archivist_db::autopilot_review_counts(&pool, "previous", &stages)
            .await
            .unwrap(),
        (1, 1)
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn autopilot_drain_skips_review_items_with_validation_errors() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    sqlx::query(
        "insert into document_inventory (paperless_document_id, current_tags) values (9, '{}')",
    )
    .execute(&pool)
    .await
    .expect("seed inventory");
    create_run_with_jobs_with_priority(
        &pool,
        9,
        &[Stage::Metadata],
        ProcessingMode::ManualReview,
        "test",
        "test",
        None,
    )
    .await
    .expect("create run");
    let jobs = claim_jobs(&pool, 1, "worker-a", 300).await.expect("claim");
    let job = &jobs[0];
    let baseline = json!({"tags": [1], "archive_identity": "test"});
    let cases = [
        ("clean", json!([])),
        (
            "soft",
            json!(["Dry-run is enabled: validated patch was evaluated but not auto-applied."]),
        ),
        (
            "low_confidence",
            json!([{"LowConfidence": {"actual": 0.3, "threshold": 0.55}}]),
        ),
        ("unknown_tag", json!([{"UnknownTag": "ai-processed"}])),
        ("empty", json!(["EmptyOutput"])),
        ("not_array", json!({"LowConfidence": {}})),
    ];
    let mut labels = std::collections::HashMap::new();
    for (name, warnings) in cases {
        let id = create_review_item(
            &pool,
            job,
            json!({"tags": [1], "case": name}),
            warnings,
            baseline.clone(),
            "worker-a",
        )
        .await
        .expect("create review item")
        .expect("lease owned");
        labels.insert(id, name);
    }

    let drained = list_pending_review_items_for_autopilot_drain(
        &pool,
        "test",
        &Stage::all_business_stages(),
        100,
    )
    .await
    .expect("drain list");
    let mut names: Vec<_> = drained.iter().map(|item| labels[&item.id]).collect();
    names.sort();
    assert_eq!(names, vec!["clean", "soft"]);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn a_removed_trigger_cancels_a_deferred_request() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let archive = uuid::Uuid::now_v7().to_string();
    let settings = archivist_db::get_runtime_settings(&pool).await.unwrap();
    let start = archivist_core::Timestamp::now();
    pool.execute("insert into document_inventory (paperless_document_id, current_tags) values (12, '{ai-ocr}')").await.unwrap();
    publish_trigger_scan(
        &pool,
        &archive,
        start,
        &[PaperlessTrigger {
            document_id: 12,
            modified_at: Some(start),
            stages: vec![Stage::Ocr],
            trigger_tag: "paperless-trigger".to_owned(),
        }],
        &trigger_cursor(&pool, &archive, &settings, &[])
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    pool.execute(
        "update document_inventory set current_tags = '{}' where paperless_document_id = 12",
    )
    .await
    .unwrap();
    assert_eq!(
        schedule_pending_triggers(&pool, &archive, &settings)
            .await
            .unwrap(),
        0
    );
    let left: i64 = sqlx::query_scalar(
        "select count(*) from paperless_pending_triggers where archive_identity = $1",
    )
    .bind(&archive)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn disabled_trigger_is_reconsidered_after_reactivation_without_a_document_edit()
-> anyhow::Result<()> {
    let pool = fresh_pool().await.expect("disposable database");
    let archive = uuid::Uuid::now_v7().to_string();
    let start = archivist_core::Timestamp::now();
    let previous: Option<serde_json::Value> =
        sqlx::query_scalar("select value from settings where key = 'runtime'")
            .fetch_optional(&pool)
            .await?;
    let mut settings = archivist_core::RuntimeSettings::default().normalized();
    settings.workflow.enabled_stages = vec![Stage::Metadata];
    settings.revision = Some(uuid::Uuid::now_v7());
    sqlx::query(
        "insert into settings (key, value) values ('runtime', $1)
                 on conflict (key) do update set value=excluded.value",
    )
    .bind(serde_json::to_value(&settings)?)
    .execute(&pool)
    .await?;
    pool.execute(
        "insert into document_inventory (paperless_document_id, current_tags)
         values (11,'{ai-ocr}'), (12,'{ai-process}')",
    )
    .await?;
    let prior = create_run_with_jobs_with_priority(
        &pool,
        11,
        &[Stage::Ocr],
        settings.workflow.mode,
        "paperless-trigger",
        "worker",
        None,
    )
    .await?;
    sqlx::query("update jobs set status='succeeded', result=$2 where run_id=$1")
        .bind(prior)
        .bind(json!({"skip_reason":archivist_db::STAGE_DISABLED_REASON}))
        .execute(&pool)
        .await?;
    sqlx::query("update pipeline_runs set status='succeeded', finished_at=now() where id=$1")
        .bind(prior)
        .execute(&pool)
        .await?;
    let requests = [
        PaperlessTrigger {
            document_id: 11,
            modified_at: Some(start),
            stages: vec![Stage::Ocr],
            trigger_tag: "paperless-trigger".into(),
        },
        PaperlessTrigger {
            document_id: 12,
            modified_at: Some(start),
            stages: vec![Stage::Ocr, Stage::Metadata],
            trigger_tag: "ai-process".into(),
        },
    ];
    let cursor = trigger_cursor(&pool, &archive, &settings, &[]).await?;
    publish_trigger_scan(&pool, &archive, start, &requests, &cursor).await?;
    let first = schedule_pending_triggers(&pool, &archive, &settings).await?;
    let active: Vec<(i32, String, bool)> = sqlx::query_as(
        "select paperless_document_id, stage, (payload->>'workflow_managed')::boolean
           from jobs where status='queued'",
    )
    .fetch_all(&pool)
    .await?;

    settings.workflow.enabled_stages = vec![Stage::Ocr, Stage::Metadata];
    settings.revision = Some(uuid::Uuid::now_v7());
    sqlx::query("update settings set value=$1 where key='runtime'")
        .bind(serde_json::to_value(&settings)?)
        .execute(&pool)
        .await?;
    let cursor = trigger_cursor(&pool, &archive, &settings, &[]).await?;
    publish_trigger_scan(
        &pool,
        &archive,
        start + time::Duration::minutes(1),
        &requests[..1],
        &cursor,
    )
    .await?;
    let second = schedule_pending_triggers(&pool, &archive, &settings).await?;
    if let Some(value) = previous {
        sqlx::query("update settings set value=$1 where key='runtime'")
            .bind(value)
            .execute(&pool)
            .await?;
    } else {
        pool.execute("delete from settings where key='runtime'")
            .await?;
    }
    assert_eq!(first, 1);
    assert_eq!(active, [(12, "metadata".to_owned(), true)]);
    assert!(cursor.since.is_none());
    assert_eq!(second, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i32>(
            "select paperless_document_id from jobs where stage='ocr' and status='queued'"
        )
        .fetch_all(&pool)
        .await?,
        [11]
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn a_pending_trigger_survives_an_unrelated_run_and_empty_delta() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let archive = uuid::Uuid::now_v7().to_string();
    let settings = archivist_db::get_runtime_settings(&pool).await.unwrap();
    let mode = settings.workflow.mode;
    let start = archivist_core::Timestamp::now();
    pool.execute("insert into document_inventory (paperless_document_id, current_tags) values (12, '{ai-ocr}')").await.unwrap();
    let active = create_run_with_jobs_with_priority(
        &pool,
        12,
        &[Stage::Metadata],
        mode,
        "manual",
        "test",
        None,
    )
    .await
    .unwrap();
    let cursor = trigger_cursor(&pool, &archive, &settings, &[])
        .await
        .unwrap();
    assert!(cursor.since.is_none());
    let requests = [PaperlessTrigger {
        document_id: 12,
        modified_at: Some(start - time::Duration::minutes(10)),
        stages: vec![Stage::Ocr],
        trigger_tag: "paperless-trigger".to_owned(),
    }];
    publish_trigger_scan(&pool, &archive, start, &requests, &cursor)
        .await
        .unwrap();
    assert_eq!(
        schedule_pending_triggers(&pool, &archive, &settings)
            .await
            .unwrap(),
        0
    );
    sqlx::query("update jobs set status = 'succeeded' where run_id = $1")
        .bind(active)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("update pipeline_runs set status = 'succeeded', finished_at = now() where id = $1")
        .bind(active)
        .execute(&pool)
        .await
        .unwrap();
    publish_trigger_scan(
        &pool,
        &archive,
        start + time::Duration::minutes(1),
        &[],
        &cursor,
    )
    .await
    .unwrap();
    assert_eq!(
        schedule_pending_triggers(&pool, &archive, &settings)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        schedule_pending_triggers(&pool, &archive, &settings)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "select count(*) from jobs where stage = 'ocr' and paperless_document_id = 12"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        1
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn latest_terminal_run_lookup_ignores_active_and_older_runs() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    pool.execute(
        r#"
        insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages, finished_at, created_at)
        values
          -- doc 1: old success, newer failure -> the failure's finish time
          (1, 'manual_review', 'ai-process', 'succeeded', '["metadata"]', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          (1, 'manual_review', 'ai-process', 'failed', '["metadata"]', '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z'),
          -- doc 2: terminal run followed by an active one -> absent
          (2, 'manual_review', 'ai-process', 'rejected', '["metadata"]', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          (2, 'manual_review', 'ai-process', 'queued', '["metadata"]', null, '2026-09-03T00:00:00Z');
        "#,
    )
    .await
    .expect("seed runs");

    let latest = latest_terminal_run_finished_at(&pool, &[1, 2, 3])
        .await
        .expect("lookup");
    assert_eq!(latest.len(), 1);
    assert_eq!(latest[&1].to_rfc3339(), "2026-09-02T00:00:00+00:00");
    assert!(
        latest_terminal_run_finished_at(&pool, &[])
            .await
            .expect("empty")
            .is_empty()
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn ai_managed_tags_are_tags_archivist_added_minus_workflow_tags() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    pool.execute(
        r#"
        insert into paperless_tags (id, name, is_workflow) values
          (1, 'Inbox', false), (2, 'archivist-ocr', true), (3, 'Rechnung', false),
          (4, 'Privat', false), (5, 'Versicherung', false);
        insert into paperless_apply_intents
          (source, source_key, owner_type, owner_id, paperless_document_id, patch_hash, patch, before_state, state)
        values
          -- landed: added 2 (workflow) and 3
          ('worker_auto', 'job:a', 'worker', 'w', 7, 'h1', '{"tags": [1, 2, 3]}', '{"tags": [1]}', 'finalized'),
          -- never landed: must not count
          ('worker_auto', 'job:b', 'worker', 'w', 7, 'h2', '{"tags": [1, 5]}', '{"tags": [1]}', 'failed'),
          -- no before_state tags (e.g. scalar-only patch): ignored
          ('worker_auto', 'job:c', 'worker', 'w', 7, 'h3', '{"tags": [4]}', '{}', 'finalized'),
          -- other document
          ('worker_auto', 'job:d', 'worker', 'w', 8, 'h4', '{"tags": [4]}', '{"tags": []}', 'finalized');
        "#,
    )
    .await
    .expect("seed intents");

    assert_eq!(
        ai_managed_tag_ids_for_document(&pool, 7)
            .await
            .expect("ai-managed"),
        vec![3]
    );
    let catalog = tag_catalog_entries_for_ids(&pool, &[2, 3, 99])
        .await
        .expect("catalog");
    assert_eq!(
        catalog,
        vec![
            (2, "archivist-ocr".to_owned(), true),
            (3, "Rechnung".to_owned(), false)
        ]
    );
}
