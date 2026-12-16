//! Review queue paging and the scope of bulk decisions, through the real router.

use crate::test_support::*;
use crate::*;

// Equal timestamps make the id tie-breaker observable across page boundaries.
async fn pending_queue(pool: &DbPool, size: i32) -> Vec<Uuid> {
    let mut ids = sqlx::query_scalar::<_, Uuid>(
        r#"
        insert into review_items (paperless_document_id, stage, status, suggested_patch, created_at)
        select n, 'metadata', 'pending', '{}'::jsonb, now()
          from generate_series(1, $1) n returning id
        "#,
    )
    .bind(size)
    .fetch_all(pool)
    .await
    .unwrap();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn workflow_preview_counts_pending_proposals_and_rejects_stale_confirmation() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (user, admin) = harness_user(&pool, "workflow-preview", &[Role::Admin]).await;
    let mut settings = RuntimeSettings::default();
    settings.paperless.base_url = "https://paperless.example.test/".into();
    settings.workflow.mode = ProcessingMode::ManualReview;
    settings.workflow.paused = true;
    settings.workflow.dry_run = false;
    let archive = settings.paperless.archive_identity().unwrap();
    archivist_db::update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    sqlx::query(
        r#"insert into review_items
            (paperless_document_id, stage, status, suggested_patch, baseline, validation_warnings)
            values (1, 'metadata', 'pending', '{}', $1, '[]'),
                   (1, 'metadata', 'pending', '{}', $1, '[]'),
                   (2, 'ocr', 'pending', '{}', $1, '["EmptyOutput"]'),
                   (3, 'ocr', 'pending', '{}', '{}', '[]')"#,
    )
    .bind(json!({"archive_identity":archive}))
    .execute(&pool)
    .await
    .unwrap();
    let api = TestApi::new(state);
    let preview = api
        .send(Method::GET, "/api/workflow/preview", &admin, None)
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.body);
    assert_eq!(preview.body["eligible_reviews"], 2);
    assert_eq!(preview.body["eligible_documents"], 1);
    assert_eq!(preview.body["mode"], "manual_review");
    assert_eq!(preview.body["enabled_stages"], json!(["ocr", "metadata"]));
    for (stages, expected) in [("ocr", 0), ("metadata", 2), ("", 0), ("metadata,ocr", 2)] {
        let scoped = api
            .send(
                Method::GET,
                &format!("/api/workflow/preview?stages={stages}"),
                &admin,
                None,
            )
            .await;
        assert_eq!(scoped.status, StatusCode::OK, "{}", scoped.body);
        assert_eq!(scoped.body["eligible_reviews"], expected);
    }
    for invalid in ["apply", "ocr,missing"] {
        let rejected = api
            .send(
                Method::GET,
                &format!("/api/workflow/preview?stages={invalid}"),
                &admin,
                None,
            )
            .await;
        assert_eq!(rejected.status, StatusCode::BAD_REQUEST);
    }
    let revision = preview.body["revision"].as_str().unwrap();
    let snapshot = api
        .send(Method::GET, "/api/dashboard/live", &admin, None)
        .await;
    assert_eq!(snapshot.status, StatusCode::OK, "{}", snapshot.body);
    assert_eq!(snapshot.body["workflow_revision"], revision);
    let updated = api
        .send(
            Method::PUT,
            "/api/workflow/mode",
            &admin,
            Some(json!({"mode":"full_auto", "expected_revision":revision})),
        )
        .await;
    assert_eq!(updated.status, StatusCode::OK, "{}", updated.body);
    assert_ne!(updated.body["revision"], revision);
    let refreshed = api
        .send(Method::GET, "/api/dashboard/live", &admin, None)
        .await;
    assert_eq!(refreshed.body["workflow_mode"], "full_auto");
    assert_eq!(
        refreshed.body["workflow_revision"],
        updated.body["revision"]
    );
    for (method, route, body) in [
        (
            Method::PUT,
            "/api/workflow/mode",
            json!({"mode":"manual_review", "expected_revision":revision}),
        ),
        (
            Method::PATCH,
            "/api/workflow/controls",
            json!({"paused":false, "expected_revision":revision}),
        ),
    ] {
        let rejected = api.send(method, route, &admin, Some(body)).await;
        assert_eq!(rejected.status, StatusCode::CONFLICT, "{}", rejected.body);
    }
    let live = archivist_db::get_runtime_settings(&pool).await.unwrap();
    assert_eq!(live.workflow.mode, ProcessingMode::FullAuto);
    assert!(live.workflow.paused);
    assert_eq!(
        archivist_db::autopilot_review_counts(&pool, &archive, &live.workflow.enabled_stages)
            .await
            .unwrap(),
        (2, 1)
    );
    sqlx::query("delete from settings where key = 'runtime'")
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn pages_and_deep_links_reach_beyond_the_first_500() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (_, session) = harness_user(&pool, "review-pages", &[Role::Reviewer]).await;
    let ids = pending_queue(&pool, 524).await;
    sqlx::query("update review_items set status = 'rejected' where id = $1")
        .bind(ids[0])
        .execute(&pool)
        .await
        .unwrap();
    let api = TestApi::new(state);
    let get = async |query: &str| {
        let response = api
            .send(
                Method::GET,
                &format!("/api/reviews?status=pending&{query}"),
                &session,
                None,
            )
            .await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        response.body
    };

    let first = get("limit=900").await;
    assert_eq!(first["total"], 523);
    assert_eq!(first["items"].as_array().unwrap().len(), 500);
    assert_eq!(first["items"][499]["id"], json!(ids[500]));
    assert_eq!(first["has_more"], true);
    let last = get("limit=100&offset=500").await;
    assert_eq!(last["items"].as_array().unwrap().len(), 23);
    assert_eq!(last["offset"], 500);
    assert_eq!(last["items"][0]["id"], json!(ids[501]));
    assert_eq!(last["has_more"], false);
    for target in [501, 523] {
        let linked = get(&format!("limit=100&focus_id={}", ids[target])).await;
        assert_eq!(linked, last);
    }
    let excluded = get(&format!("limit=100&focus_id={}", ids[0])).await;
    assert_eq!(excluded["offset"], 0);
    assert_eq!(excluded["items"][0]["id"], json!(ids[1]));
    let missing = get(&format!("focus_id={}", Uuid::now_v7())).await;
    assert_eq!(missing, excluded);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn review_page_names_only_the_effective_visible_patch_ids() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (_, session) = harness_user(&pool, "review-labels", &[Role::Reviewer]).await;
    let ids = pending_queue(&pool, 2).await;
    sqlx::query(
        "insert into paperless_tags (id, name) values (104104, 'Office'), (104105, 'Travel')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("insert into paperless_custom_fields (id, name) values (104104, 'Paid')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("update review_items set suggested_patch = $1")
        .bind(json!({ "tags": [104105] }))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("update review_items set edited_patch = $1 where id = $2")
        .bind(json!({ "tags": [104104, 104106], "custom_fields": [{ "field": 104104, "value": false }] }))
        .bind(ids[0])
        .execute(&pool).await.unwrap();
    let api = TestApi::new(state);
    let page = api
        .send(
            Method::GET,
            "/api/reviews?status=pending&limit=1",
            &session,
            None,
        )
        .await;
    sqlx::query("delete from paperless_tags where id in (104104, 104105)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("delete from paperless_custom_fields where id = 104104")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(page.status, StatusCode::OK);
    assert_eq!(
        page.body["catalog"],
        json!({
            "tags": { "104104": "Office" },
            "custom_fields": { "104104": "Paid" }
        })
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn auto_fix_only_touches_the_previewed_page() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (_, session) = harness_user(&pool, "review-preview", &[Role::Reviewer]).await;
    let ids = pending_queue(&pool, 4).await;
    let api = TestApi::new(state);
    let preview = async |body| {
        api.send(
            Method::POST,
            "/api/reviews/auto-fix-preview",
            &session,
            Some(body),
        )
        .await
    };
    let confirm = async |body| {
        api.send(Method::POST, "/api/reviews/auto-fix", &session, Some(body))
            .await
    };
    let newest = preview(json!({"limit": 2})).await;
    assert_eq!(newest.status, StatusCode::OK);
    assert_eq!(newest.body["sample"][0]["id"], json!(ids[0]));
    let older = preview(json!({"limit": 2, "ids": &ids[2..]})).await;
    assert_eq!(older.status, StatusCode::OK, "{}", older.body);
    assert_eq!(older.body["total_pending"], 2);
    assert_eq!(older.body["sample"][0]["id"], json!(ids[2]));
    let token = &older.body["preview_token"];
    assert_ne!(token, &newest.body["preview_token"]);
    assert_eq!(
        preview(json!({"ids": null})).await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    for invalid in [json!([]), json!([ids[2], ids[2]]), json!(&ids)] {
        assert_eq!(
            preview(json!({"limit": 2, "ids": invalid})).await.status,
            StatusCode::BAD_REQUEST
        );
    }
    // A changed selection must never fall back to the head of the queue.
    let wrong_page = confirm(json!({"limit": 2, "preview_token": token})).await;
    assert_eq!(wrong_page.status, StatusCode::CONFLICT);
    // Incoming work must not displace a single previewed row.
    pending_queue(&pool, 1).await;
    let request = json!({"limit": 2, "ids": &ids[2..], "preview_token": token});
    let result = confirm(request.clone()).await;
    assert_eq!(result.status, StatusCode::OK, "{}", result.body);
    assert_eq!(result.body["rejected"], 2, "{}", result.body);
    assert_eq!(confirm(request).await.status, StatusCode::CONFLICT);
    let remaining = archivist_db::list_reviews(&pool, Some("pending"), 10)
        .await
        .unwrap();
    assert_eq!(remaining.len(), 3);
    assert_eq!(remaining[1].id, ids[0]);
    assert_eq!(remaining[2].id, ids[1]);
}
