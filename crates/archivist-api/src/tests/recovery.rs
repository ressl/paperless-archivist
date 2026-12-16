//! Dashboard alerts, the bounded recovery sample and the corresponding actions.

use crate::test_support::*;
use crate::*;

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn recovery_scope_matches_actions_beyond_first_hundred_and_ignores_active_work() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (_, admin) = harness_user(&pool, "recovery-scope", &[Role::Admin]).await;
    // The oldest 103 rows are expired leases. The sample has no room for
    // the two runs without jobs (104, 112) or the completed job (105).
    // Include recent, healthy, waiting and exhausted cases in the same data.
    sqlx::query(
        r#"with runs as (
             insert into pipeline_runs
               (paperless_document_id, mode, trigger_tag, status, stages, updated_at)
             select n, 'manual_review', 'recovery-test',
                    case when n in (104,112) then 'queued' when n = 105 then 'applying' else 'running' end,
                    '["ocr"]'::jsonb,
                    now() - case when n <= 103 then interval '40 minutes'
                                 when n = 111 then interval '2 minutes'
                                 else interval '15 minutes' end
               from generate_series(1,112) n
             returning id, paperless_document_id as doc, updated_at
           )
           insert into jobs
             (run_id, paperless_document_id, stage, status, attempts, max_attempts, lease_until, updated_at)
           select id, doc, 'ocr',
                  case doc when 105 then 'succeeded' when 109 then 'queued'
                           when 110 then 'waiting_review' when 111 then 'failed'
                           else 'running' end,
                  case when doc = 107 then 3 else 1 end, 3,
                  now() + case doc when 106 then interval '-2 minutes'
                                   when 108 then interval '5 minutes'
                                   else interval '-25 minutes' end,
                  updated_at
             from runs where doc not in (104,112)"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let api = TestApi::new(state);
    let live = api
        .send(Method::GET, "/api/dashboard/live", &admin, None)
        .await;
    assert_eq!(live.status, StatusCode::OK, "{}", live.body);
    let alerts = live.body["needs_attention"].as_array().unwrap();
    for (kind, count) in [("stale_leases", 103), ("stuck_runs", 3)] {
        let item = alerts.iter().find(|a| a["kind"] == kind).unwrap();
        assert_eq!(item["count"], count, "{kind}");
    }

    let path = "/api/operations/recovery";
    let preview = api.send(Method::GET, path, &admin, None).await;
    assert_eq!(preview.status, StatusCode::OK);
    assert_eq!(
        preview.body["counts"],
        json!({"stale_leases":103, "stuck_runs":3})
    );
    let sample = preview.body["items"].as_array().unwrap();
    assert_eq!(sample.len(), 100);
    assert!(sample.iter().all(|row| row["reason"] == "stale_lease"));
    let shorter = api
        .send(
            Method::GET,
            "/api/operations/recovery?older_than_seconds=60",
            &admin,
            None,
        )
        .await;
    assert_eq!(
        shorter.body["counts"],
        json!({"stale_leases":104, "stuck_runs":4})
    );

    for (action, count) in [("stale-leases", (103, 0, 0)), ("stuck-runs", (0, 2, 1))] {
        let result = api
            .send(
                Method::POST,
                &format!("{path}/{action}"),
                &admin,
                Some(json!({})),
            )
            .await;
        assert_eq!(result.status, StatusCode::OK, "{}", result.body);
        assert_eq!(
            result.body["summary"],
            json!({
                "stale_leases_requeued":count.0, "stuck_runs_failed":count.1, "stuck_runs_completed":count.2
            })
        );
    }
    let remaining = api.send(Method::GET, path, &admin, None).await;
    assert_eq!(remaining.body["items"], json!([]));
    assert_eq!(
        remaining.body["counts"],
        json!({"stale_leases":0, "stuck_runs":0})
    );
    let live = api
        .send(Method::GET, "/api/dashboard/live", &admin, None)
        .await;
    assert!(
        !live.body["needs_attention"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["kind"] == "stuck_runs" || item["kind"] == "stale_leases")
    );
}
