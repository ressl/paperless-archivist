//! Regression coverage for the dashboard Stage-Matrix. The inventory snapshot
//! may temporarily contain legacy status values, but authoritative full tags
//! and terminal review rejections must never be reported as pending work.

use archivist_core::DashboardRange;
use archivist_db::{connect, get_backlog_counts, get_dashboard_stats, migrate};
use chrono::{Duration, TimeZone, Utc};
use sqlx::Executor;

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn dashboard_pending_excludes_full_tagged_and_rejected_documents() {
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
          ocr_status, metadata_status, complete
        ) values
          (1, '{ai-processed}', true,  'unknown',   'unknown',  true),
          (2, '{}',             false, 'succeeded', 'rejected', false),
          (3, '{}',             false, 'unknown',   'unknown',  false),
          (4, '{}',             false, 'succeeded', 'waiting_review', false);
        update document_inventory set current_run_status = 'waiting_review', needs_review = true
           where paperless_document_id = 4;
        insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages)
        values (4, 'manual_review', 'test', 'waiting_review', '["ocr", "metadata"]');

        -- Exactly 100 calls across 52 models, one 10s outlier. Include a
        -- boundary call but neither the earlier one nor the end instant.
        insert into ai_provider_calls (
          run_id, stage, purpose, provider, model, duration_ms, input_tokens, output_tokens, created_at
        )
        select pr.id, 'ocr', 'ocr_page', 'vendor', 'model-' || (n % 52),
               case when n = 100 then 10000 else 100 end, 12, 3,
               case when n = 0 then '2026-03-28 14:05:00+00'::timestamptz
                    when n = 101 then '2026-03-29 14:35:00+00'::timestamptz
                    else '2026-03-28 14:35:00+00'::timestamptz end
          from pipeline_runs pr cross join generate_series(0, 101) as g(n);
        insert into jobs (run_id, paperless_document_id, stage, status, payload, created_at, updated_at)
        select pr.id, 4, stage, 'succeeded', '{}', stamp, stamp
          from pipeline_runs pr cross join (values
            ('ocr', '2026-03-28 14:05:00+00'::timestamptz),
            ('metadata', '2026-03-28 14:35:00+00'::timestamptz)
          ) j(stage, stamp);
        "#,
    )
    .await
    .expect("seed dashboard inventory states");

    let now = Utc
        .with_ymd_and_hms(2026, 3, 29, 14, 35, 0)
        .single()
        .unwrap();
    let counts = get_backlog_counts(&pool).await.expect("backlog counts");
    let dashboard = get_dashboard_stats(
        &pool,
        DashboardRange::Last24Hours,
        &counts,
        now,
        now - Duration::hours(24),
    )
    .await
    .expect("dashboard stats");

    let ocr = dashboard
        .stage_status
        .iter()
        .find(|stage| stage.stage == "ocr")
        .expect("OCR stage row");
    assert_eq!(ocr.complete, 3);
    assert_eq!(ocr.waiting_review, 0);
    assert_eq!(ocr.p95_duration_ms, Some(100));
    assert_eq!(ocr.pending, 1);
    assert_eq!(ocr.failed, 0);

    let metadata = dashboard
        .stage_status
        .iter()
        .find(|stage| stage.stage == "metadata")
        .expect("metadata stage row");
    assert_eq!(metadata.complete, 2);
    assert_eq!(metadata.pending, 1);
    assert_eq!(metadata.failed, 0);
    assert_eq!(metadata.waiting_review, 1);
    assert_eq!(metadata.p95_duration_ms, None);

    assert_eq!(dashboard.provider_usage.len(), 52);
    assert_eq!(
        dashboard
            .provider_usage
            .iter()
            .map(|p| p.request_count)
            .sum::<i64>(),
        100
    );
    assert_eq!(
        dashboard
            .cost_series
            .iter()
            .map(|b| b.request_count)
            .sum::<i64>(),
        100
    );
    assert_eq!(dashboard.cost_series[0].input_tokens, 1200);
    assert_eq!(dashboard.cost_series[0].output_tokens, 300);
    assert_eq!(dashboard.kpis.throughput, 1);
    assert_eq!(
        dashboard
            .throughput_series
            .iter()
            .map(|b| b.jobs_succeeded)
            .sum::<i64>(),
        1
    );
}
