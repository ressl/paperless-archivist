use archivist_db::{connect, migrate};
use sqlx::{Executor, Row};
use tokio::sync::Mutex;
use uuid::Uuid;

// Migration 0001 installs pg_trgm in the first schema on the search path.
// The extension is database-wide. Keep the temporary schema's whole lifetime,
// including its removal, separate from the fresh install in public.
static MIGRATION_LOCK: Mutex<()> = Mutex::const_new(());

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 18"]
async fn worker_waits_for_catalog_sync_and_tag_binding_migrations() {
    let _guard = MIGRATION_LOCK.lock().await;
    let url = std::env::var("DATABASE_URL").expect("disposable PostgreSQL 18");
    // A single connection holds the test schema's search_path throughout.
    let pool = connect(&url, 1).await.unwrap();
    let schema = format!("worker_upgrade_{}", Uuid::new_v4().simple());
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "create schema {schema}; set search_path to {schema}, public;"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let dir = std::env::var("ARCHIVIST_MIGRATIONS_DIR").unwrap_or_else(|_| "migrations".into());
    let migrator = sqlx::migrate::Migrator::new(std::path::Path::new(&dir))
        .await
        .unwrap();
    for version in [62_i64, 63] {
        migrator.run_to(version, &pool).await.unwrap();
        let applied: i64 =
            sqlx::query_scalar("select max(version) from _sqlx_migrations where success")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(applied, version);
        assert!(
            archivist_db::require_worker_schema(&pool).await.is_err(),
            "worker accepted incomplete schema {version}"
        );
    }
    migrator.run(&pool).await.unwrap();
    archivist_db::require_worker_schema(&pool)
        .await
        .expect("fully migrated worker schema");
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "reset search_path; drop schema {schema} cascade;"
    )))
    .execute(&pool)
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "requires PostgreSQL 18; run scripts/verify/migration_smoke.sh"]
async fn migrations_apply_on_fresh_postgresql_18_database() {
    let _guard = MIGRATION_LOCK.lock().await;
    let database_url =
        std::env::var("DATABASE_URL").expect("DATABASE_URL must point to a PostgreSQL 18 database");
    let pool = connect(&database_url, 10)
        .await
        .expect("connect to PostgreSQL 18 test database");

    migrate(&pool).await.expect("apply all migrations");
    archivist_db::require_worker_schema(&pool)
        .await
        .expect("worker can start after the API migrations");

    let completion_reconcile_installed: bool = sqlx::query_scalar(
        "select exists(select 1 from _sqlx_migrations where version = 52 and success)",
    )
    .fetch_one(&pool)
    .await
    .expect("inspect migration 0052");
    assert!(
        completion_reconcile_installed,
        "migration 0052 must be installed"
    );

    pool.execute(
        r#"
        insert into document_inventory (
          paperless_document_id, current_tags,
          has_ocr_completion_tag, has_tagging_completion_tag, has_full_completion_tag,
          ocr_status, metadata_status, complete
        ) values
          (900001, '{}', false, false, true,  'unknown', 'unknown',  false),
          (900002, '{}', false, true,  false, 'failed',  'rejected', false),
          (900003, '{}', false, false, false, 'failed',  'rejected', true)
        on conflict (paperless_document_id) do nothing
        "#,
    )
    .await
    .expect("seed pre-0052 inventory drift");

    let migrations_dir =
        std::env::var("ARCHIVIST_MIGRATIONS_DIR").unwrap_or_else(|_| "migrations".to_owned());
    let migration_sql = std::fs::read_to_string(format!(
        "{migrations_dir}/0052_reconcile_inventory_completion_status.sql"
    ))
    .expect("read migration 0052");
    // SAFETY: this is the repository-owned, fixed migration file under test;
    // no runtime or user input is interpolated into the SQL contents.
    sqlx::raw_sql(sqlx::AssertSqlSafe(migration_sql))
        .execute(&pool)
        .await
        .expect("reapply idempotent migration 0052 fixture");

    let full_tagged = sqlx::query(
        "select ocr_status, metadata_status, complete from document_inventory where paperless_document_id = 900001",
    )
    .fetch_one(&pool)
    .await
    .expect("fetch full-tagged fixture");
    assert_eq!(
        full_tagged.try_get::<String, _>("ocr_status").unwrap(),
        "succeeded"
    );
    assert_eq!(
        full_tagged.try_get::<String, _>("metadata_status").unwrap(),
        "succeeded"
    );
    assert!(full_tagged.try_get::<bool, _>("complete").unwrap());

    let metadata_tagged = sqlx::query(
        "select ocr_status, metadata_status, complete from document_inventory where paperless_document_id = 900002",
    )
    .fetch_one(&pool)
    .await
    .expect("fetch metadata-tagged fixture");
    assert_eq!(
        metadata_tagged.try_get::<String, _>("ocr_status").unwrap(),
        "failed"
    );
    assert_eq!(
        metadata_tagged
            .try_get::<String, _>("metadata_status")
            .unwrap(),
        "succeeded"
    );
    assert!(!metadata_tagged.try_get::<bool, _>("complete").unwrap());

    let untagged = sqlx::query(
        "select ocr_status, metadata_status, complete from document_inventory where paperless_document_id = 900003",
    )
    .fetch_one(&pool)
    .await
    .expect("fetch untagged fixture");
    assert_eq!(
        untagged.try_get::<String, _>("ocr_status").unwrap(),
        "failed"
    );
    assert_eq!(
        untagged.try_get::<String, _>("metadata_status").unwrap(),
        "rejected"
    );
    assert!(!untagged.try_get::<bool, _>("complete").unwrap());

    let version_num: i32 = sqlx::query("select current_setting('server_version_num')::int")
        .fetch_one(&pool)
        .await
        .expect("read PostgreSQL version")
        .try_get(0)
        .expect("parse PostgreSQL version");
    assert!(
        version_num >= 180000,
        "PostgreSQL 18 or newer is required, got {version_num}"
    );

    let tables: i64 = sqlx::query(
        r#"
        select count(*)::bigint
          from information_schema.tables
         where table_schema = 'public'
           and table_name in (
             'users',
             'settings',
             'document_inventory',
             'pipeline_runs',
             'jobs',
             'review_items',
             'audit_events',
             'notification_state'
           )
        "#,
    )
    .fetch_one(&pool)
    .await
    .expect("inspect migrated tables")
    .try_get(0)
    .expect("read table count");

    assert_eq!(tables, 8, "all GA tables should exist after migration");

    let stage_priority_generated: String = sqlx::query(
        r#"
        select attgenerated::text
          from pg_attribute
         where attrelid = 'jobs'::regclass
           and attname = 'stage_priority'
           and not attisdropped
        "#,
    )
    .fetch_one(&pool)
    .await
    .expect("inspect jobs.stage_priority generation mode")
    .try_get(0)
    .expect("read generated mode");

    assert_eq!(
        stage_priority_generated, "s",
        "jobs.stage_priority must be stored so its index is supported"
    );

    // Regression: v1.5.14 Bundle D shipped find_metadata_dedup_source with a
    // SQL query that referenced ai_artifacts.paperless_document_id and
    // ai_artifacts.normalized — neither column exists. The query compiled
    // (sqlx::query is not schema-checked) and only blew up at runtime in
    // prod, failing every metadata job. Calling it here against the empty
    // fresh DB exercises the SQL parser and column resolution against the
    // real schema; if a future change re-introduces a non-existent column
    // it will fail loudly in CI instead of in front of operators.
    let dedup = archivist_db::find_metadata_dedup_source(&pool, 0, "deadbeef").await;
    assert!(
        dedup.is_ok(),
        "find_metadata_dedup_source must parse against the live schema: {:?}",
        dedup.err()
    );

    // v1.5.21 metadata-trace helpers. Same regression pattern: every helper
    // referenced by the `GET /api/inventory/{id}/metadata-trace` route runs
    // against the empty fresh-migration DB so a future "non-existent column"
    // bug is caught at CI time rather than in front of operators. Throwaway
    // ids — the DB is empty so each call must return None/empty without
    // touching real rows.
    let throwaway_doc_id = 0;
    let throwaway_run_id = Uuid::nil();

    let header = archivist_db::latest_metadata_run_for_document(&pool, throwaway_doc_id).await;
    assert!(
        matches!(header, Ok(None)),
        "latest_metadata_run_for_document must parse against the live schema: {:?}",
        header.err()
    );

    let artifact = archivist_db::latest_metadata_artifact_for_run(&pool, throwaway_run_id).await;
    assert!(
        matches!(artifact, Ok(None)),
        "latest_metadata_artifact_for_run must parse against the live schema: {:?}",
        artifact.err()
    );

    let reviews = archivist_db::metadata_review_items_for_run(&pool, throwaway_run_id).await;
    assert!(
        matches!(&reviews, Ok(items) if items.is_empty()),
        "metadata_review_items_for_run must parse against the live schema: {:?}",
        reviews.err()
    );

    let audit = archivist_db::latest_apply_audit_for_run(&pool, throwaway_run_id).await;
    assert!(
        matches!(audit, Ok(None)),
        "latest_apply_audit_for_run must parse against the live schema: {:?}",
        audit.err()
    );
}
