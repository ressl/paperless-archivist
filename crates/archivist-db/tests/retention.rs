//! DB-required integration tests for apply_security_retention:
//!   * ocr_page_cache rows must not outlive the artifact retention (full OCR
//!     page text);
//!   * terminal pipeline_runs past runs_retention_days are pruned — jobs go
//!     with them via CASCADE, review history survives with run_id nulled,
//!     active runs and recent terminal runs stay (#310).
//!
//! Run locally with `DATABASE_URL=postgres://... cargo test -p archivist-db -- --ignored`.

use archivist_core::{RuntimeSettings, Timestamp};
use archivist_db::{
    DbPool, RetentionCounts, apply_security_retention, apply_security_retention_at, connect,
    migrate, preview_security_retention,
};
use sqlx::{Executor, Row};
use tokio::sync::{Mutex, MutexGuard};
use uuid::Uuid;

/// The tests in this binary truncate shared tables and then assert on their
/// global contents; run in parallel they race each other's truncate. Serialize
/// them on a shared lock (held for the whole test via the returned guard).
static DB_TABLE_LOCK: Mutex<()> = Mutex::const_new(());

async fn fresh_pool() -> Option<(MutexGuard<'static, ()>, DbPool)> {
    let guard = DB_TABLE_LOCK.lock().await;
    let url = std::env::var("DATABASE_URL").ok()?;
    let pool = connect(&url, 10).await.expect("connect test database (DB integration tests share one database: run them serially with `-- --ignored --test-threads=1`, see scripts/verify/migration_smoke.sh)");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(
        r#"truncate ocr_page_cache, ai_artifacts, review_items, jobs, pipeline_runs,
                    document_inventory, audit_events, dashboard_snapshots restart identity cascade;"#,
    )
    .await
    .expect("truncate test tables");
    Some((guard, pool))
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn retention_prunes_expired_ocr_page_cache_rows() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    sqlx::query(
        r#"
        insert into ocr_page_cache (paperless_document_id, page_index, page_hash, ocr_text, created_at)
        values (1, 0, 'hash-old', 'old page text', now() - interval '60 days'),
               (1, 1, 'hash-new', 'new page text', now())
        "#,
    )
    .execute(&pool)
    .await
    .expect("seed cache rows");

    let mut settings = RuntimeSettings::default();
    settings.security.ai_artifact_retention_days = 30;
    settings.security.audit_retention_days = 30;

    let result = apply_security_retention(&pool, &settings, Uuid::now_v7())
        .await
        .expect("apply retention");
    assert_eq!(result.ocr_page_cache_deleted, 1);

    let remaining: i64 = sqlx::query_scalar("select count(*) from ocr_page_cache")
        .fetch_one(&pool)
        .await
        .expect("count cache rows");
    assert_eq!(remaining, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn retention_preview_counts_overlapping_windows_once_and_freezes_the_cutoff() {
    let (_guard, pool) = fresh_pool().await.unwrap();
    let expired = seed_run(&pool, 21, "succeeded", 100).await;
    let active = seed_run(&pool, 22, "waiting_review", 100).await;
    seed_job(&pool, expired, 21, "succeeded").await;
    seed_job(&pool, active, 22, "waiting_review").await;

    // In each table, one row expires both ways. Another expires only by age
    // despite the active run. The fresh child of the active run survives.
    for parent in [expired, active] {
        sqlx::query(
            "insert into ai_artifacts (run_id, stage, provider, model, input_hash, created_at)
             values ($1, 'ocr', 'test', 'model', 'old', now() - interval '60 days'),
                    ($1, 'ocr', 'test', 'model', 'new', now())",
        )
        .bind(parent)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "insert into ai_provider_calls (run_id, stage, purpose, provider, model,
                 duration_ms, input_tokens, output_tokens, created_at)
             values ($1, 'ocr', 'ocr', 'test', 'model', 1, 2, 3, now() - interval '60 days'),
                    ($1, 'ocr', 'ocr', 'test', 'model', 1, 2, 3, now())",
        )
        .bind(parent)
        .execute(&pool)
        .await
        .unwrap();
    }
    let as_of: Timestamp = sqlx::query_scalar("select now() - interval '1 day'")
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query(
        "insert into ocr_page_cache (paperless_document_id, page_index, page_hash, ocr_text, created_at)
         values (21, 0, 'expired', 'expire', $1::timestamptz - interval '31 days'),
                (21, 1, 'exact', 'keep', $1::timestamptz - interval '720 hours')"
    ).bind(as_of).execute(&pool).await.unwrap();
    pool.execute(
        "insert into dashboard_snapshots (captured_at, total_documents, complete,
        missing_ocr, waiting_review, failed, running, never_processed)
        values (now() - interval '60 days', 2, 1, 0, 1, 0, 0, 0)",
    )
    .await
    .unwrap();
    let mut settings = RuntimeSettings::default();
    settings.security.ai_artifact_retention_days = 30;
    settings.security.runs_retention_days = 90;
    settings.security.audit_retention_days = 30;
    let counts = preview_security_retention(&pool, &settings, as_of)
        .await
        .unwrap();
    assert_eq!(
        counts,
        RetentionCounts {
            pipeline_runs: 1,
            jobs: 1,
            ai_artifacts: 3,
            provider_calls: 3,
            ocr_page_cache: 1,
            dashboard_snapshots: 1,
            audit_events: 0,
        }
    );
    let result = apply_security_retention_at(&pool, &settings, Uuid::now_v7(), as_of)
        .await
        .unwrap();
    assert_eq!(result.pipeline_runs_deleted, counts.pipeline_runs);
    assert_eq!(result.jobs_deleted, counts.jobs);
    assert_eq!(result.ai_artifacts_deleted, counts.ai_artifacts);
    assert_eq!(result.provider_calls_deleted, counts.provider_calls);
    assert_eq!(result.ocr_page_cache_deleted, counts.ocr_page_cache);
    assert_eq!(
        result.dashboard_snapshots_deleted,
        counts.dashboard_snapshots
    );
    assert_eq!(result.audit_events_deleted, counts.audit_events);
    assert_eq!(
        preview_security_retention(&pool, &settings, as_of)
            .await
            .unwrap(),
        RetentionCounts::default()
    );
    assert_eq!(
        preview_security_retention(&pool, &settings, Timestamp::now())
            .await
            .unwrap()
            .ocr_page_cache,
        1
    );
}

async fn seed_run(pool: &DbPool, document_id: i32, status: &str, age_days: i32) -> Uuid {
    sqlx::query_scalar(
        r#"
        insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages, created_at, updated_at)
        values ($1, 'full_auto', 'ai-process', $2, '["ocr"]'::jsonb,
                now() - make_interval(days => $3), now() - make_interval(days => $3))
        returning id
        "#,
    )
    .bind(document_id)
    .bind(status)
    .bind(age_days)
    .fetch_one(pool)
    .await
    .expect("insert pipeline run")
}

async fn seed_job(pool: &DbPool, run_id: Uuid, document_id: i32, status: &str) -> Uuid {
    sqlx::query_scalar(
        r#"
        insert into jobs (run_id, paperless_document_id, stage, status, payload)
        values ($1, $2, 'ocr', $3, '{}'::jsonb)
        returning id
        "#,
    )
    .bind(run_id)
    .bind(document_id)
    .bind(status)
    .fetch_one(pool)
    .await
    .expect("insert job")
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn retention_prunes_terminal_runs_but_keeps_reviews_and_active_runs() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    // Old terminal run: must be pruned, its job CASCADEs away, its review
    // item survives with run_id nulled.
    let old_done = seed_run(&pool, 1, "succeeded", 400).await;
    seed_job(&pool, old_done, 1, "succeeded").await;
    // This recent artifact is pruned with the older run.
    sqlx::query(
        "insert into ai_artifacts (run_id, stage, provider, model, input_hash)
                 values ($1, 'metadata', 'test', 'model', 'hash')",
    )
    .bind(old_done)
    .execute(&pool)
    .await
    .unwrap();
    let review_id: Uuid = sqlx::query_scalar(
        r#"
        insert into review_items (run_id, paperless_document_id, stage, status, suggested_patch)
        values ($1, 1, 'metadata', 'applied', '{}'::jsonb)
        returning id
        "#,
    )
    .bind(old_done)
    .fetch_one(&pool)
    .await
    .expect("insert review item");

    // Old but still active run: never pruned regardless of age.
    let old_active = seed_run(&pool, 2, "waiting_review", 400).await;
    seed_job(&pool, old_active, 2, "waiting_review").await;

    // Recent terminal run: inside the retention window, stays.
    let recent_done = seed_run(&pool, 3, "failed", 5).await;

    // Inventory row pointing at the pruned run: last_run_id nulls out via the
    // FK added in migration 0041 instead of dangling.
    sqlx::query(
        r#"
        insert into document_inventory (paperless_document_id, current_tags, last_run_id)
        values (1, '{}', $1)
        "#,
    )
    .bind(old_done)
    .execute(&pool)
    .await
    .expect("seed inventory row");

    let mut settings = RuntimeSettings::default();
    settings.security.runs_retention_days = 90;

    let result = apply_security_retention(&pool, &settings, Uuid::now_v7())
        .await
        .expect("apply retention");
    assert_eq!(result.pipeline_runs_deleted, 1, "only the old terminal run");
    assert_eq!(result.jobs_deleted, 1);
    assert_eq!(result.ai_artifacts_deleted, 1);

    let remaining_runs: Vec<Uuid> = sqlx::query("select id from pipeline_runs")
        .fetch_all(&pool)
        .await
        .expect("list runs")
        .into_iter()
        .map(|row| row.try_get("id").expect("run id"))
        .collect();
    assert!(
        !remaining_runs.contains(&old_done),
        "old terminal run pruned"
    );
    assert!(remaining_runs.contains(&old_active), "active run survives");
    assert!(remaining_runs.contains(&recent_done), "recent run survives");

    let job_count: i64 = sqlx::query_scalar("select count(*) from jobs where run_id = $1")
        .bind(old_done)
        .fetch_one(&pool)
        .await
        .expect("count cascaded jobs");
    assert_eq!(job_count, 0, "jobs of the pruned run CASCADE away");

    let review_run: Option<Uuid> = sqlx::query("select run_id from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("review item survives")
        .try_get("run_id")
        .expect("read review run_id");
    assert_eq!(
        review_run, None,
        "review history keeps the row, loses the run pointer"
    );

    let last_run: Option<Uuid> =
        sqlx::query("select last_run_id from document_inventory where paperless_document_id = 1")
            .fetch_one(&pool)
            .await
            .expect("inventory row")
            .try_get("last_run_id")
            .expect("read last_run_id");
    assert_eq!(
        last_run, None,
        "inventory pointer nulls out instead of dangling"
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn run_retention_must_not_invalidate_retained_audit_hashes() {
    let (_guard, p) = fresh_pool().await.unwrap();
    let run_id = seed_run(&p, 1, "succeeded", 100).await;
    let job_id = seed_job(&p, run_id, 1, "succeeded").await;
    let actor = Uuid::now_v7();
    archivist_db::append_audit(
        &p,
        archivist_core::AuditEventInput {
            event_type: "review.retention-fixture".into(),
            actor_type: "user".into(),
            actor_id: Some(actor.to_string()),
            run_id: Some(run_id),
            job_id: Some(job_id),
            paperless_document_id: Some(1),
            before: None,
            after: None,
            metadata: None,
            outcome: "success".into(),
            error_message: None,
            source_ip: None,
            user_agent: None,
        },
    )
    .await
    .unwrap();
    assert!(
        archivist_db::verify_audit_integrity(&p).await.unwrap().ok,
        "fixture chain starts valid"
    );
    sqlx::query("update jobs set status='succeeded',lease_owner=null,lease_until=null where id=$1")
        .bind(job_id)
        .execute(&p)
        .await
        .unwrap();
    sqlx::query("update pipeline_runs set status='succeeded',created_at=now()-interval '100 days' where id=$1").bind(run_id).execute(&p).await.unwrap();
    let mut settings = archivist_core::RuntimeSettings::default();
    settings.security.runs_retention_days = 90;
    settings.security.audit_retention_days = 365;
    let result = archivist_db::apply_security_retention(&p, &settings, actor)
        .await
        .unwrap();
    assert_eq!(result.pipeline_runs_deleted, 1);
    let after = archivist_db::verify_audit_integrity(&p).await.unwrap();
    assert!(
        after.ok,
        "normal retention changed hashed FK fields of retained events: {after:?}"
    );
}
