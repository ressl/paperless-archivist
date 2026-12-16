//! Audit log cursor, CSV and router-level audit tests.

use crate::test_support::*;
use crate::*;

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn retention_confirmation_uses_preview_time_and_rejects_changed_settings_before_deletion() {
    let state = security_db_state().await.unwrap();
    let pool = state.pool.clone();
    let (user, admin) = harness_user(&pool, "retention", &[Role::Admin]).await;
    let (_, viewer) = harness_user(&pool, "retention-reader", &[Role::Auditor]).await;
    let mut settings = RuntimeSettings::default();
    settings.security.ai_artifact_retention_days = 30;
    archivist_db::update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    sqlx::query("truncate ocr_page_cache")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "insert into ocr_page_cache (paperless_document_id, page_index, page_hash, ocr_text, created_at)
         values (91, 0, 'old', 'test', now() - interval '40 days')"
    ).execute(&pool).await.unwrap();

    let api = TestApi::new(state);
    let preview = "/api/audit/retention/preview";
    let apply = "/api/audit/retention/apply";
    let path = |data: &Value| {
        format!(
            "{apply}?expected_revision={}&as_of={}",
            data["revision"].as_str().unwrap(),
            data["as_of"].as_str().unwrap()
        )
    };
    assert_eq!(
        api.send(Method::GET, preview, &viewer, None).await.status,
        StatusCode::FORBIDDEN
    );
    let first = api.send(Method::GET, preview, &admin, None).await;
    assert_eq!(first.status, StatusCode::OK);
    assert_eq!(first.body["ai_artifact_retention_days"], 30);
    assert_eq!(first.body["counts"]["ocr_page_cache"], 1);
    settings.security.ai_artifact_retention_days = 10;
    archivist_db::update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    let stale = api
        .send(Method::POST, &path(&first.body), &admin, None)
        .await;
    assert_eq!(stale.status, StatusCode::CONFLICT);
    for date in ["9999-01-01T00:00:00Z", "bad"] {
        assert_eq!(
            api.send(Method::POST, &format!("{apply}?as_of={date}"), &admin, None)
                .await
                .status,
            StatusCode::BAD_REQUEST
        );
    }
    let second = api.send(Method::GET, preview, &admin, None).await;
    assert_eq!(second.body["ai_artifact_retention_days"], 10);
    assert_eq!(second.body["counts"]["ocr_page_cache"], 1);
    // The row reaches the exact age boundary at the time of the preview.
    // A later POST using the request clock would also delete this row.
    sqlx::query(
        "insert into ocr_page_cache (paperless_document_id, page_index, page_hash, ocr_text, created_at)
         values (92, 0, 'edge', 'test', $1::timestamptz - interval '240 hours')"
    ).bind(second.body["as_of"].as_str().unwrap().parse::<Timestamp>().unwrap())
        .execute(&pool).await.unwrap();
    let result = api
        .send(Method::POST, &path(&second.body), &admin, None)
        .await;
    assert_eq!(result.status, StatusCode::OK);
    assert_eq!(result.body["ocr_page_cache_deleted"], 1);
    let legacy = api.send(Method::POST, apply, &admin, None).await;
    assert_eq!(legacy.status, StatusCode::OK);
    assert_eq!(legacy.body["ocr_page_cache_deleted"], 1);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn filtered_audit_csv_matches_the_log_across_pages_and_tied_timestamps() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (user, session) = harness_user(&pool, "audit-download", &[Role::Auditor]).await;
    let name = sqlx::query_scalar::<_, String>("select username from users where id=$1")
        .bind(user)
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query(
        r#"insert into audit_events (event_type, actor_type, actor_id, paperless_document_id, outcome, created_at, hash_version)
             select case when n = 502 then 'other' when n % 2 = 0 then 'alpha' else 'beta' end,
                    case when n = 503 then 'worker' else 'user' end,
                    case when n = 504 then 'other' else $1 end,
                    case when n = 505 then 48 else 47 end,
                    case when n = 506 then 'failed' else 'success' end,
                    case when n = 507 then timestamptz '2026-04-19 00:00:00+00'
                         when n = 508 then timestamptz '2026-04-17 23:59:59+00'
                         else timestamptz '2026-04-18 23:59:59.123456+00' end, null
               from generate_series(1, 508) n"#,
    ).bind(user.to_string()).execute(&pool).await.unwrap();
    let api = TestApi::new(state);
    let query = format!(
        "actor={}&actor_type=user&document_id=47&event_type=alpha%2Cbeta&outcome=success&from=2026-04-18&to=2026-04-18",
        name.to_uppercase()
    );
    let first = api
        .send(
            Method::GET,
            &format!("/api/audit?{query}&limit=500"),
            &session,
            None,
        )
        .await;
    assert_eq!(first.status, StatusCode::OK);
    let cursor = first.body["next_cursor"].as_str().unwrap();
    let second = api
        .send(
            Method::GET,
            &format!("/api/audit?{query}&cursor={cursor}"),
            &session,
            None,
        )
        .await;
    let expected = [&first, &second]
        .into_iter()
        .flat_map(|page| page.body["items"].as_array().unwrap())
        .map(|row| row["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(expected.len(), 501);
    let download = api
        .send(
            Method::GET,
            &format!("/api/audit/export.csv?{query}&limit=1&cursor={cursor}"),
            &session,
            None,
        )
        .await;
    assert_eq!(download.status, StatusCode::OK, "{}", download.body);
    let ids = download
        .body
        .as_str()
        .unwrap()
        .lines()
        .skip(1)
        .map(|line| line.split_once(',').unwrap().0)
        .collect::<Vec<_>>();
    assert_eq!(ids, expected);
    let filtered = api
        .send(
            Method::GET,
            "/api/audit/export.csv?event_type=audit.exported",
            &session,
            None,
        )
        .await;
    assert_eq!(
        filtered.body.as_str().unwrap().lines().count(),
        2,
        "only the previous export"
    );
    for invalid in ["from=not-a-date", "to=2026-02-30", "document_id=abc"] {
        let bad = api
            .send(
                Method::GET,
                &format!("/api/audit/export.csv?{invalid}"),
                &session,
                None,
            )
            .await;
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);
    }
}

#[test]
fn csv_export_escapes_special_characters() {
    assert_eq!(csv_escape("plain"), "plain");
    assert_eq!(csv_escape("a,b"), "\"a,b\"");
    assert_eq!(csv_escape("a\"b"), "\"a\"\"b\"");
}

#[test]
fn audit_cursor_and_time_bounds_round_trip() {
    let created_at = Timestamp::now();
    let id = Uuid::now_v7();
    let cursor = encode_audit_cursor(created_at, id);
    let (decoded_at, decoded_id) = decode_audit_cursor(&cursor).expect("decode");
    assert_eq!(decoded_id, id);
    assert_eq!(decoded_at, created_at.truncate_micros());
    for bad in ["", "not base64!", "Zm9v"] {
        assert_eq!(
            decode_audit_cursor(bad).expect_err(bad).status,
            StatusCode::BAD_REQUEST
        );
    }
    let from = parse_audit_time_bound("from", Some("2026-09-27"), false)
        .unwrap()
        .unwrap();
    let to = parse_audit_time_bound("to", Some("2026-09-27"), true)
        .unwrap()
        .unwrap();
    assert_eq!(to - from, Duration::days(1));
    assert_eq!(
        parse_audit_time_bound("to", Some("2026-09-27T10:00:00+02:00"), true)
            .unwrap()
            .unwrap()
            .to_rfc3339(),
        "2026-09-27T08:00:00+00:00"
    );
    assert!(parse_audit_time_bound("from", Some("yesterday"), false).is_err());
    assert!(
        parse_audit_time_bound("from", Some("  "), false)
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn audit_log_filters_pages_and_redacts_details_through_the_router() {
    // #448
    let Some(state) = security_db_state().await else {
        return;
    };
    let pool = state.pool.clone();
    let (auditor, auditor_session) = harness_user(&pool, "auditor", &[Role::Auditor]).await;
    let (_, viewer_session) = harness_user(&pool, "audit-viewer", &[Role::Viewer]).await;
    for index in 0..3 {
        append_audit(
            &pool,
            AuditEventInput {
                event_type: "document.patch_confirmed".to_owned(),
                actor_type: "user".to_owned(),
                actor_id: Some(auditor.to_string()),
                run_id: None,
                job_id: None,
                paperless_document_id: Some(448000 + index),
                before: Some(json!({ "title": "old", "password": "hunter2" })),
                after: Some(json!({ "title": format!("new {index}") })),
                metadata: None,
                outcome: "success".to_owned(),
                error_message: None,
                source_ip: None,
                user_agent: None,
            },
        )
        .await
        .expect("fixture");
    }
    let api = TestApi::new(state);

    let denied = api
        .send(
            Method::GET,
            "/api/audit?document_id=448001",
            &viewer_session,
            None,
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    let one = api
        .send(
            Method::GET,
            "/api/audit?document_id=448001",
            &auditor_session,
            None,
        )
        .await;
    assert_eq!(one.status, StatusCode::OK, "{}", one.body);
    assert_eq!(one.body["items"].as_array().unwrap().len(), 1);
    assert_eq!(one.body["items"][0]["has_changes"], true);
    assert_eq!(one.body["next_cursor"], Value::Null);

    // Two pages of the actor's events.
    let first = api
        .send(
            Method::GET,
            &format!("/api/audit?actor={auditor}&event_type=document.patch_confirmed&limit=2"),
            &auditor_session,
            None,
        )
        .await;
    assert_eq!(first.body["items"].as_array().unwrap().len(), 2);
    let cursor = first.body["next_cursor"]
        .as_str()
        .expect("cursor")
        .to_owned();
    let second = api
        .send(
            Method::GET,
            &format!(
                "/api/audit?actor={auditor}&event_type=document.patch_confirmed&limit=2&cursor={cursor}"
            ),
            &auditor_session,
            None,
        )
        .await;
    let second_items = second.body["items"].as_array().unwrap();
    assert_eq!(second_items.len(), 1);
    assert_eq!(second_items[0]["paperless_document_id"], 448000);
    assert_eq!(second.body["next_cursor"], Value::Null);

    let bad_cursor = api
        .send(
            Method::GET,
            "/api/audit?cursor=nope",
            &auditor_session,
            None,
        )
        .await;
    assert_eq!(bad_cursor.status, StatusCode::BAD_REQUEST);
    let bad_from = api
        .send(Method::GET, "/api/audit?from=soon", &auditor_session, None)
        .await;
    assert_eq!(bad_from.status, StatusCode::BAD_REQUEST);

    let id = one.body["items"][0]["id"].as_str().unwrap().to_owned();
    let detail = api
        .send(
            Method::GET,
            &format!("/api/audit/{id}"),
            &auditor_session,
            None,
        )
        .await;
    assert_eq!(detail.status, StatusCode::OK, "{}", detail.body);
    assert_eq!(detail.body["before"]["title"], "old");
    assert_eq!(detail.body["before"]["password"], "[REDACTED]");
    assert_eq!(detail.body["after"]["title"], "new 1");
    let missing = api
        .send(
            Method::GET,
            &format!("/api/audit/{}", Uuid::now_v7()),
            &auditor_session,
            None,
        )
        .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
}
