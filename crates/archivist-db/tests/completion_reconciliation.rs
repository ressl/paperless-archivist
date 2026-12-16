//! Candidate selection for Paperless' global completion-tag reconciliation.
//! The query must only return documents whose enabled stages are terminal and
//! whose current run is not active or waiting for review.

use std::sync::LazyLock;

use archivist_core::{ProcessingMode, Stage, WorkflowRules};
use archivist_db::{
    completed_document_ids_missing_full_tag, connect, create_run_with_jobs, job_completes_workflow,
    migrate, queue_missing_pipeline, release_completion_tag_reservation,
    reserve_completion_tag_reconcile,
};
use sqlx::{Executor, Row};
use tokio::{
    sync::Mutex,
    time::{Duration, timeout},
};

static DB_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn skipped_jobs_distinguish_a_disabled_stage_from_a_completed_policy_decision() {
    let _guard = DB_LOCK.lock().await;
    let pool = connect(&std::env::var("DATABASE_URL").unwrap(), 4)
        .await
        .unwrap();
    migrate(&pool).await.unwrap();
    pool.execute(
        "truncate document_inventory, pipeline_runs, audit_events restart identity cascade",
    )
    .await
    .unwrap();
    for (doc, before, disabled, expected) in [
        (1, "unknown", true, "unknown"),
        (2, "rejected", true, "rejected"),
        (3, "succeeded", true, "succeeded"),
        (4, "failed", true, "failed"),
        (5, "unknown", false, "skipped"),
    ] {
        create_run_with_jobs(
            &pool,
            doc,
            &[Stage::Metadata],
            ProcessingMode::ManualReview,
            "manual",
            "test",
        )
        .await
        .unwrap();
        sqlx::query(
            "update document_inventory set metadata_status = $2 where paperless_document_id = $1",
        )
        .bind(doc)
        .bind(before)
        .execute(&pool)
        .await
        .unwrap();
        let jobs = archivist_db::claim_jobs_for_archive(
            &pool,
            1,
            "no-op-worker",
            300,
            Some("archive-a"),
            true,
        )
        .await
        .unwrap();
        let job = &jobs[0];
        let result = if disabled {
            serde_json::json!({"skipped":"no metadata fields are enabled in workflow settings", "skip_reason":"stage_disabled"})
        } else {
            serde_json::json!({"skipped":"all metadata fields skipped by model omission or overwrite policy"})
        };
        assert!(
            archivist_db::complete_job(&pool, job, "no-op-worker", result)
                .await
                .unwrap()
        );
        let status: String = sqlx::query_scalar(
            "select metadata_status from document_inventory where paperless_document_id = $1",
        )
        .bind(doc)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(status, expected, "document {doc}");
        let updates = sqlx::query_scalar::<_, i64>(
            "select count(*) from workflow_tag_updates where job_id = $1",
        )
        .bind(job.id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if disabled {
            assert_eq!(updates, 0, "an inactive step must not consume trigger tags");
            assert!(
                !job_completes_workflow(&pool, job.id, &[Stage::Metadata])
                    .await
                    .unwrap()
            );
        } else {
            assert_eq!(updates, 1, "a policy skip still handles the request");
            assert!(
                job_completes_workflow(&pool, job.id, &[Stage::Metadata])
                    .await
                    .unwrap()
            );
        }
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn historical_disabled_metadata_is_reopened_only_for_an_unambiguous_first_attempt() {
    let _guard = DB_LOCK.lock().await;
    let pool = connect(&std::env::var("DATABASE_URL").unwrap(), 4)
        .await
        .unwrap();
    migrate(&pool).await.unwrap();
    pool.execute("truncate document_inventory, pipeline_runs, audit_events, settings restart identity cascade")
        .await.unwrap();
    let archive = archivist_db::get_runtime_settings(&pool)
        .await
        .unwrap()
        .paperless
        .archive_identity()
        .unwrap();
    let stages = [Stage::Metadata];
    for doc in [1, 2, 3, 4, 5, 6, 7, 8, 8] {
        create_run_with_jobs(
            &pool,
            doc,
            &stages,
            ProcessingMode::ManualReview,
            "manual",
            "test",
        )
        .await
        .unwrap();
        let jobs = archivist_db::claim_jobs_for_archive(
            &pool,
            1,
            "legacy-worker",
            300,
            Some(&archive),
            true,
        )
        .await
        .unwrap();
        assert!(
            archivist_db::complete_job(&pool, &jobs[0], "legacy-worker", serde_json::json!({}))
                .await
                .unwrap()
        );
    }
    pool.execute(r#"
        update jobs set result = '{"skipped":"no metadata fields are enabled in workflow settings"}'
            where paperless_document_id <> 6;
        update jobs set tag_archive_identity = 'other' where paperless_document_id = 4;
        update document_inventory set has_full_completion_tag = true where paperless_document_id = 2;
        update document_inventory set has_tagging_completion_tag = true where paperless_document_id = 3;
        update document_inventory set metadata_status = 'rejected' where paperless_document_id = 5;
        update document_inventory set last_run_id = null where paperless_document_id = 7;
    "#).await.unwrap();
    assert!(
        archivist_db::repair_disabled_metadata_status(&pool, "other")
            .await
            .is_err()
    );
    assert_eq!(
        archivist_db::repair_disabled_metadata_status(&pool, &archive)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        archivist_db::repair_disabled_metadata_status(&pool, &archive)
            .await
            .unwrap(),
        0
    );
    let states: Vec<String> = sqlx::query_scalar(
        "select metadata_status from document_inventory order by paperless_document_id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        states,
        [
            "unknown",
            "succeeded",
            "succeeded",
            "succeeded",
            "rejected",
            "succeeded",
            "succeeded",
            "succeeded"
        ]
    );
    let queued = queue_missing_pipeline(
        &pool,
        &stages,
        ProcessingMode::ManualReview,
        "auto-selector",
        "worker",
        &WorkflowRules::default(),
        Some(10),
    )
    .await
    .unwrap();
    assert_eq!(queued, 1);
    let selected: Vec<i32> =
        sqlx::query_scalar("select paperless_document_id from jobs where status = 'queued'")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(selected, vec![1]);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn a_one_stage_run_cannot_claim_the_other_stage_was_processed() {
    let _db_lock = DB_LOCK.lock().await;
    let pool = connect(&std::env::var("DATABASE_URL").unwrap(), 4)
        .await
        .unwrap();
    migrate(&pool).await.unwrap();
    pool.execute(
        "truncate document_inventory, pipeline_runs, audit_events restart identity cascade",
    )
    .await
    .unwrap();
    let both = [Stage::Ocr, Stage::Metadata];
    for (doc, stage) in [(1, Stage::Ocr), (2, Stage::Metadata)] {
        let run = create_run_with_jobs(
            &pool,
            doc,
            &[stage],
            ProcessingMode::ManualReview,
            "manual",
            "test",
        )
        .await
        .unwrap();
        let job = sqlx::query_scalar("select id from jobs where run_id = $1")
            .bind(run)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(!job_completes_workflow(&pool, job, &both).await.unwrap());
        assert!(job_completes_workflow(&pool, job, &[stage]).await.unwrap());
        assert!(!job_completes_workflow(&pool, job, &[]).await.unwrap());
        // Prior work can be known from a sync or a terminal local decision.
        sqlx::query(
            "update document_inventory set
               has_tagging_completion_tag = ($1 = 1),
               ocr_status = case when $1 = 2 then 'skipped' else 'unknown' end
             where paperless_document_id = $1",
        )
        .bind(doc)
        .execute(&pool)
        .await
        .unwrap();
        assert!(job_completes_workflow(&pool, job, &both).await.unwrap());
        sqlx::query(
            "update document_inventory set last_run_id = null where paperless_document_id = $1",
        )
        .bind(doc)
        .execute(&pool)
        .await
        .unwrap();
        assert!(!job_completes_workflow(&pool, job, &both).await.unwrap());
    }
    let run = create_run_with_jobs(&pool, 3, &both, ProcessingMode::FullAuto, "manual", "test")
        .await
        .unwrap();
    let jobs: Vec<uuid::Uuid> =
        sqlx::query_scalar("select id from jobs where run_id = $1 order by stage_priority")
            .bind(run)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(jobs.len(), 2);
    assert!(
        !job_completes_workflow(&pool, jobs[0], &[Stage::Ocr])
            .await
            .unwrap()
    );
    assert!(!job_completes_workflow(&pool, jobs[1], &both).await.unwrap());
    sqlx::query("update jobs set status='succeeded' where id=$1")
        .bind(jobs[0])
        .execute(&pool)
        .await
        .unwrap();
    pool.execute(
        "update document_inventory set ocr_status='succeeded' where paperless_document_id=3",
    )
    .await
    .unwrap();
    assert!(job_completes_workflow(&pool, jobs[1], &both).await.unwrap());
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn completion_candidates_require_every_enabled_stage_to_be_terminal() {
    let _db_lock = DB_LOCK.lock().await;
    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL test database");
    let pool = connect(&database_url, 10)
        .await
        .expect("connect test database (DB integration tests share one database: run them serially with `-- --ignored --test-threads=1`, see scripts/verify/migration_smoke.sh)");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(
        r#"
        truncate document_inventory, jobs, pipeline_runs, review_items,
                 ai_artifacts, audit_events restart identity cascade;
        insert into document_inventory (
          paperless_document_id, current_tags, has_full_completion_tag,
          ocr_status, metadata_status, current_run_status, complete
        ) values
          (1, '{}',             false, 'succeeded', 'succeeded', null,             false),
          (2, '{}',             false, 'succeeded', 'unknown',   null,             false),
          (3, '{}',             false, 'succeeded', 'rejected',  'rejected',       false),
          (4, '{ai-processed}', true,  'succeeded', 'succeeded', 'succeeded',      true),
          (5, '{}',             false, 'succeeded', 'succeeded', 'running',        false),
          (6, '{}',             false, 'succeeded', 'succeeded', 'waiting_review', false),
          (7, '{}',             false, 'succeeded', 'succeeded', 'queued',         false),
          (8, '{}',             false, 'succeeded', 'succeeded', 'applying',       false);
        "#,
    )
    .await
    .expect("seed reconciliation candidates");

    let both = completed_document_ids_missing_full_tag(&pool, &[Stage::Ocr, Stage::Metadata])
        .await
        .expect("both-stage candidates");
    assert_eq!(both, vec![1, 3]);

    let ocr_only = completed_document_ids_missing_full_tag(&pool, &[Stage::Ocr])
        .await
        .expect("OCR-only candidates");
    assert_eq!(ocr_only, vec![1, 2, 3]);

    let disabled = completed_document_ids_missing_full_tag(&pool, &[])
        .await
        .expect("disabled-stage candidates");
    assert!(disabled.is_empty());
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn completion_reconcile_guard_rechecks_after_candidate_selection() {
    let _db_lock = DB_LOCK.lock().await;
    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL test database");
    let pool = connect(&database_url, 10)
        .await
        .expect("connect test database (DB integration tests share one database: run them serially with `-- --ignored --test-threads=1`, see scripts/verify/migration_smoke.sh)");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(
        r#"
        truncate document_inventory, jobs, pipeline_runs, review_items,
                 ai_artifacts, audit_events restart identity cascade;
        insert into document_inventory (
          paperless_document_id, current_tags, has_full_completion_tag,
          ocr_status, metadata_status, current_run_status, complete
        ) values (10, '{}', false, 'succeeded', 'succeeded', null, false);
        "#,
    )
    .await
    .expect("seed reconciliation race candidate");

    let initially_selected =
        completed_document_ids_missing_full_tag(&pool, &[Stage::Ocr, Stage::Metadata])
            .await
            .expect("select initial candidate");
    assert_eq!(initially_selected, vec![10]);

    create_run_with_jobs(
        &pool,
        10,
        &[Stage::Ocr, Stage::Metadata],
        ProcessingMode::ManualReview,
        "race-test",
        "test",
    )
    .await
    .expect("start a run after initial selection");

    let reserved = reserve_completion_tag_reconcile(&pool, 10, &[Stage::Ocr, Stage::Metadata])
        .await
        .expect("recheck candidate under lock");
    assert!(
        reserved.is_none(),
        "an active run created after candidate selection must cancel the write"
    );
}

/// #410: the reservation commits immediately (no advisory lock or pooled
/// connection held across the Paperless PATCH). A temporary lease excludes
/// the document until success, release or expiry.
#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn completion_reconcile_reservation_does_not_hold_locks_across_http() {
    let _db_lock = DB_LOCK.lock().await;
    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL test database");
    let pool = connect(&database_url, 10)
        .await
        .expect("connect test database (DB integration tests share one database: run them serially with `-- --ignored --test-threads=1`, see scripts/verify/migration_smoke.sh)");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(
        r#"
        truncate document_inventory, jobs, pipeline_runs, review_items,
                 ai_artifacts, audit_events restart identity cascade;
        insert into document_inventory (
          paperless_document_id, current_tags, has_full_completion_tag,
          ocr_status, metadata_status, current_run_status, complete
        ) values (11, '{}', false, 'succeeded', 'succeeded', null, false);
        "#,
    )
    .await
    .expect("seed lock candidate");

    let stages = [Stage::Ocr, Stage::Metadata];
    let initial = reserve_completion_tag_reconcile(&pool, 11, &stages)
        .await
        .expect("reserve")
        .expect("first lease");
    let row = sqlx::query(
        "select has_full_completion_tag, complete from document_inventory where paperless_document_id = 11",
    )
    .fetch_one(&pool)
    .await
    .expect("inventory");
    assert!(!row.get::<bool, _>("has_full_completion_tag"));
    assert!(!row.get::<bool, _>("complete"));
    assert!(
        completed_document_ids_missing_full_tag(&pool, &stages)
            .await
            .expect("candidates")
            .is_empty()
    );
    // A second reservation for the same document is refused.
    assert!(
        reserve_completion_tag_reconcile(&pool, 11, &stages)
            .await
            .expect("second reserve")
            .is_none()
    );
    let queued = queue_missing_pipeline(
        &pool,
        &stages,
        ProcessingMode::ManualReview,
        "auto-selector",
        "worker",
        &WorkflowRules::default(),
        Some(10),
    )
    .await
    .expect("auto-selector");
    assert_eq!(queued, 0, "reserved document is not auto-selected");

    sqlx::query("update document_inventory set completion_claim_until = now() - interval '1 second' where paperless_document_id = 11")
        .execute(&pool).await.expect("expire interrupted reservation");
    assert_eq!(
        completed_document_ids_missing_full_tag(&pool, &stages)
            .await
            .unwrap(),
        vec![11]
    );
    let claim = reserve_completion_tag_reconcile(&pool, 11, &stages)
        .await
        .unwrap()
        .unwrap();
    release_completion_tag_reservation(&pool, 11, initial)
        .await
        .expect("late release");
    assert!(
        reserve_completion_tag_reconcile(&pool, 11, &stages)
            .await
            .unwrap()
            .is_none()
    );

    // No lock is held while the Paperless write would run: run creation for
    // the same document is not blocked.
    timeout(
        Duration::from_secs(2),
        create_run_with_jobs(
            &pool,
            11,
            &[Stage::Ocr],
            ProcessingMode::ManualReview,
            "parallel-run-test",
            "test",
        ),
    )
    .await
    .expect("run creation is not blocked by the reservation")
    .expect("run created");

    release_completion_tag_reservation(&pool, 11, claim)
        .await
        .expect("release");
    let row = sqlx::query(
        "select has_full_completion_tag, complete from document_inventory where paperless_document_id = 11",
    )
    .fetch_one(&pool)
    .await
    .expect("inventory");
    assert!(!row.get::<bool, _>("has_full_completion_tag"));
    assert!(!row.get::<bool, _>("complete"));
}
