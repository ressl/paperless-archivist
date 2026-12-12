use crate::*;

#[test]
fn active_apply_ownership_is_a_conflict() {
    let error = ApiError::from(anyhow::Error::new(archivist_apply::ApplySourceBusy));
    assert_eq!(error.status, StatusCode::CONFLICT);
}

#[test]
fn edited_review_retains_new_objects_alongside_document_fields() {
    let input = json!({
        "patch": {
            "title": "Edited invoice",
            "tags": [7],
            "archivist_new_objects": {
                "tags": ["New tag"],
                "correspondent": "New correspondent"
            }
        }
    });
    let request: EditReviewRequest = serde_json::from_value(input.clone()).expect("edit request");
    let stored = serde_json::to_value(request.patch).expect("persist edited patch");
    assert_eq!(stored, input["patch"]);
    let pending = archivist_apply::PendingNewObjects::from_patch_value(
        &stored,
        &archivist_core::WorkflowTags::default(),
    );
    assert_eq!(pending.tags, ["New tag"]);
    assert_eq!(pending.correspondent.as_deref(), Some("New correspondent"));
}

#[test]
fn edited_review_can_remove_pending_objects_and_clear_reference_fields() {
    for sidecar in [None, Some(json!({})), Some(Value::Null)] {
        let mut patch = json!({"title": "Edited", "correspondent": null, "document_type": null});
        if let Some(sidecar) = sidecar {
            patch[archivist_apply::PENDING_NEW_OBJECTS_KEY] = sidecar;
        }
        let request: EditReviewRequest =
            serde_json::from_value(json!({"patch": patch})).expect("edit request");
        let stored = serde_json::to_value(request.patch).expect("persist edited patch");
        assert_eq!(stored["correspondent"], Value::Null);
        assert!(
            stored.get("correspondent").is_some(),
            "the clear must not be omitted"
        );
        assert!(stored.get("document_type").is_some());
        assert!(
            archivist_apply::PendingNewObjects::from_patch_value(
                &stored,
                &archivist_core::WorkflowTags::default(),
            )
            .is_empty()
        );
    }
}

#[test]
fn edited_review_rejects_malformed_pending_object_names() {
    for sidecar in [
        json!({"tags": [42]}),
        json!({"correspondent": 42}),
        json!({"tags": "invalid"}),
    ] {
        assert!(
            serde_json::from_value::<EditReviewRequest>(json!({
                "patch": {"title": "Edited", "archivist_new_objects": sidecar}
            }))
            .is_err()
        );
    }
}

/// The real edit route must keep the review sidecar through persistence,
/// materialize it at apply time, and send explicit reference clears to
/// Paperless. No live Paperless instance or credentials are used.
#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn edited_review_applies_pending_objects_and_explicit_nulls() {
    use crate::test_support::*;

    #[derive(Default)]
    struct PaperlessState {
        document: Value,
        tags: Vec<Value>,
        created_tags: Vec<String>,
        created_correspondents: Vec<String>,
    }
    type MockState = Arc<tokio::sync::Mutex<PaperlessState>>;

    async fn document(State(state): State<MockState>) -> Json<Value> {
        Json(state.lock().await.document.clone())
    }
    async fn patch_document(
        State(state): State<MockState>,
        Json(patch): Json<Value>,
    ) -> Json<Value> {
        let mut state = state.lock().await;
        assert!(
            patch
                .get(archivist_apply::PENDING_NEW_OBJECTS_KEY)
                .is_none()
        );
        for (key, value) in patch.as_object().unwrap() {
            state.document[key] = value.clone();
        }
        Json(state.document.clone())
    }
    async fn tags(State(state): State<MockState>) -> Json<Value> {
        let state = state.lock().await;
        Json(json!({"count": state.tags.len(), "next": null, "results": state.tags}))
    }
    async fn create_tag(State(state): State<MockState>, Json(body): Json<Value>) -> Json<Value> {
        let mut state = state.lock().await;
        state
            .created_tags
            .push(body["name"].as_str().unwrap().to_owned());
        let tag = json!({"id": 100 + state.tags.len(), "name": body["name"]});
        state.tags.push(tag.clone());
        Json(tag)
    }
    async fn correspondents() -> Json<Value> {
        Json(json!({"count": 0, "next": null, "results": []}))
    }
    async fn create_correspondent(
        State(state): State<MockState>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        state
            .lock()
            .await
            .created_correspondents
            .push(body["name"].as_str().unwrap().to_owned());
        Json(json!({"id": 200, "name": body["name"]}))
    }

    let Some(state) = security_db_state().await else {
        return;
    };
    let pool = state.pool.clone();
    let (admin, session) = harness_user(&pool, "review-editor", &[Role::Admin]).await;
    let original = get_runtime_settings(&pool)
        .await
        .expect("original settings");
    let mock = Arc::new(tokio::sync::Mutex::new(PaperlessState {
        document: json!({
            "id": 1, "title": "Old title", "tags": [], "correspondent": null,
            "document_type": 9, "content": "body", "custom_fields": []
        }),
        tags: original
            .workflow
            .tags
            .all()
            .into_iter()
            .enumerate()
            .map(|(index, name)| json!({"id": index + 1, "name": name}))
            .collect(),
        ..Default::default()
    }));
    let mut baseline = archivist_apply::review_apply_baseline(
        &serde_json::from_value(mock.lock().await.document.clone()).unwrap(),
    );
    let app = Router::new()
        .route("/api/documents/{id}/", get(document).patch(patch_document))
        .route("/api/tags/", get(tags).post(create_tag))
        .route(
            "/api/correspondents/",
            get(correspondents).post(create_correspondent),
        )
        .with_state(mock.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let secret_id = upsert_encrypted_secret(
        &pool,
        &state.config.secret_key,
        &format!("review-paperless-{}", Uuid::now_v7()),
        &SecretString::from("test-paperless-token".to_owned()),
        admin,
    )
    .await
    .expect("test token");
    let mut settings = original.clone();
    settings.paperless.base_url = format!("http://{address}/");
    settings.paperless.token_secret_id = Some(secret_id);
    settings.paperless.active_archive = String::new();
    settings.paperless.archive_profiles.clear();
    baseline["archive_identity"] = json!(settings.paperless.archive_identity().unwrap());
    settings.tagging.allow_new_tags = true;
    settings.metadata.allow_new_correspondents = true;
    update_runtime_settings(&pool, &settings, admin)
        .await
        .expect("mock settings");

    let review_id: Uuid = sqlx::query_scalar(
        "insert into review_items (paperless_document_id, stage, status, suggested_patch, validation_warnings, baseline) values (1, 'metadata', 'pending', $1, '[]', $2) returning id",
    ).bind(json!({"title": "Suggested", "archivist_new_objects": {"tags": ["New tag"], "correspondent": "New correspondent"}}))
        .bind(&baseline).fetch_one(&pool).await.expect("pending review");
    let api = TestApi::new(state);
    let response = api.send(Method::POST, &format!("/api/reviews/{review_id}/edit"), &session, Some(json!({
        "patch": {
            "title": "Edited title", "document_type": null,
            "archivist_new_objects": {"tags": ["New tag"], "correspondent": "New correspondent"}
        }
    }))).await;
    // A second review was based on the original empty correspondent. The
    // first one filled it, so neither new catalog object should be created.
    let stale_id: Uuid = sqlx::query_scalar(
        "insert into review_items (paperless_document_id, stage, status, suggested_patch, validation_warnings, baseline)
         values (1, 'metadata', 'pending', $1, '[]', $2) returning id",
    )
    .bind(json!({"archivist_new_objects": {"tags": ["Other tag"], "correspondent": "Other correspondent"}}))
    .bind(&baseline)
    .fetch_one(&pool).await.unwrap();
    let stale = api
        .send(
            Method::POST,
            &format!("/api/reviews/{stale_id}/approve"),
            &session,
            None,
        )
        .await;
    // Restore shared settings before any assertions so a test failure cannot
    // redirect a subsequent integration test to this stopped mock server.
    update_runtime_settings(&pool, &original, admin)
        .await
        .expect("restore settings");
    server.abort();
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.body);
    let mock = mock.lock().await;
    assert_eq!(mock.document["title"], "Edited title");
    assert_eq!(mock.document["document_type"], Value::Null);
    assert_eq!(mock.document["correspondent"], 200);
    assert_eq!(mock.created_tags, ["New tag"]);
    assert_eq!(mock.created_correspondents, ["New correspondent"]);
    let row = sqlx::query("select status, edited_patch from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("review result");
    assert_eq!(row.get::<String, _>("status"), "applied");
    let edited: Value = row.get("edited_patch");
    assert_eq!(edited["archivist_new_objects"]["tags"], json!(["New tag"]));
    assert!(edited.get("document_type").is_some());
}

// Regressions for archive isolation (#459) and explicit limit clearing (#465).
#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn archive_switch_never_applies_or_previews_another_archives_review() {
    use crate::test_support::*;
    type S = Arc<tokio::sync::Mutex<Value>>;
    async fn document(State(s): State<S>) -> Json<Value> {
        Json(s.lock().await["document"].clone())
    }
    async fn patch(State(s): State<S>, Json(p): Json<Value>) -> Json<Value> {
        let mut s = s.lock().await;
        let count = s["patch_count"].as_u64().unwrap() + 1;
        s["patch_count"] = json!(count);
        for (k, v) in p.as_object().unwrap() {
            s["document"][k] = v.clone();
        }
        Json(s["document"].clone())
    }
    async fn tags(State(s): State<S>) -> Json<Value> {
        let s = s.lock().await;
        Json(json!({"count":s["tags"].as_array().unwrap().len(),"next":null,"results":s["tags"]}))
    }
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (actor, session) = harness_user(&pool, "intensive-archives", &[Role::Admin]).await;
    let original = get_runtime_settings(&pool).await.unwrap();
    let mut tag_list: Vec<Value> = original
        .workflow
        .tags
        .all()
        .into_iter()
        .enumerate()
        .map(|(i, n)| json!({"id":100+i,"name":n}))
        .collect();
    tag_list.push(json!({"id":11,"name":"Unrelated B-only business tag"}));
    let b: S = Arc::new(tokio::sync::Mutex::new(
        json!({"patch_count":0,"tags":tag_list,"document":{"id":1,"title":"Unrelated document in archive B","content":"private B","tags":[20],"correspondent":null,"document_type":null,"custom_fields":[]}}),
    ));
    let app = Router::new()
        .route("/api/documents/{id}/", get(document).patch(patch))
        .route("/api/tags/", get(tags))
        .with_state(b.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let a_token = upsert_encrypted_secret(
        &pool,
        &state.config.secret_key,
        "intensive-archive-a",
        &SecretString::from("fixture-a".to_string()),
        actor,
    )
    .await
    .unwrap();
    let b_token = upsert_encrypted_secret(
        &pool,
        &state.config.secret_key,
        "intensive-archive-b",
        &SecretString::from("fixture-b".to_string()),
        actor,
    )
    .await
    .unwrap();
    let mut settings = original.clone();
    settings.paperless.base_url = "https://archive-a.example.test/".into();
    settings.paperless.token_secret_id = Some(a_token);
    settings.paperless.active_archive = "a".into();
    settings.paperless.archive_profiles = vec![
        archivist_core::PaperlessArchiveProfile {
            name: "a".into(),
            base_url: settings.paperless.base_url.clone(),
            token_secret_id: Some(a_token),
            enabled: true,
        },
        archivist_core::PaperlessArchiveProfile {
            name: "b".into(),
            base_url: format!("http://{addr}/"),
            token_secret_id: Some(b_token),
            enabled: true,
        },
    ];
    update_runtime_settings(&pool, &settings, actor)
        .await
        .unwrap();
    let a_document:archivist_paperless::PaperlessDocumentDetail=serde_json::from_value(json!({"id":1,"title":"Document from archive A","content":"private A","tags":[10],"correspondent":null,"document_type":null,"custom_fields":[]})).unwrap();
    let mut baseline = archivist_apply::review_apply_baseline(&a_document);
    baseline["archive_identity"] = json!(settings.paperless.archive_identity().unwrap());
    let id:Uuid=sqlx::query_scalar("insert into review_items (paperless_document_id,stage,status,suggested_patch,validation_warnings,baseline) values (1,'metadata','pending',$1,'[]',$2) returning id").bind(json!({"tags":[10,11]})).bind(baseline).fetch_one(&pool).await.unwrap();
    settings.paperless.active_archive = "b".into();
    update_runtime_settings(&pool, &settings, actor)
        .await
        .unwrap();
    let api = TestApi::new(state);
    let response = api
        .send(
            Method::POST,
            &format!("/api/reviews/{id}/approve"),
            &session,
            None,
        )
        .await;
    let preview = api
        .send(
            Method::GET,
            &format!("/api/reviews/{id}/preview"),
            &session,
            None,
        )
        .await;
    update_runtime_settings(&pool, &original, actor)
        .await
        .unwrap();
    server.abort();
    assert_eq!(response.status, StatusCode::CONFLICT, "{}", response.body);
    assert_eq!(preview.status, StatusCode::CONFLICT, "{}", preview.body);
    let b = b.lock().await;
    assert_eq!(
        b["patch_count"], 0,
        "an A review changed archive B through the real router: status={}, document={}",
        response.status, b["document"]
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn workflow_limit_can_be_cleared_through_http() {
    use crate::test_support::*;
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (actor, session) = harness_user(&pool, "intensive-controls", &[Role::Admin]).await;
    let original = get_runtime_settings(&pool).await.unwrap();
    let mut settings = original.clone();
    settings.workflow.hourly_document_limit = Some(100);
    settings.workflow.daily_document_limit = Some(200);
    update_runtime_settings(&pool, &settings, actor)
        .await
        .unwrap();
    let api = TestApi::new(state);
    let response = api
        .send(
            Method::PATCH,
            "/api/workflow/controls",
            &session,
            Some(json!({"hourly_document_limit":null,"daily_document_limit":null})),
        )
        .await;
    update_runtime_settings(&pool, &original, actor)
        .await
        .unwrap();
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert!(
        response.body["workflow"]["hourly_document_limit"].is_null(),
        "200 response silently kept the old hourly limit: {}",
        response.body["workflow"]["hourly_document_limit"]
    );
}

// Explicit null clears existing limits (#465).
#[test]
fn workflow_controls_preserves_explicit_null() {
    let request: UpdateWorkflowControlsRequest = serde_json::from_value(
        json!({"hourly_document_limit": null, "daily_document_limit": null}),
    )
    .expect("valid workflow-control patch");
    assert_eq!(
        request.hourly_document_limit,
        Some(None),
        "explicit null must clear an existing limit, rather than act like an omitted field"
    );
    assert_eq!(request.daily_document_limit, Some(None));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn explicit_conflict_resolution_preserves_intervening_changes() {
    use crate::test_support::*;
    type Mock = Arc<tokio::sync::Mutex<Value>>;
    async fn document(State(s): State<Mock>) -> Json<Value> {
        Json(s.lock().await.clone())
    }
    async fn patch(State(s): State<Mock>, Json(p): Json<Value>) -> Json<Value> {
        let mut s = s.lock().await;
        for (k, v) in p.as_object().unwrap() {
            s[k] = v.clone();
        }
        Json(s.clone())
    }
    async fn tags() -> Json<Value> {
        let tags: Vec<Value> = archivist_core::WorkflowTags::default()
            .all()
            .iter()
            .enumerate()
            .map(|(i, name)| json!({"id": i+1, "name": name}))
            .collect();
        Json(json!({"count": tags.len(), "next": null, "results": tags}))
    }
    let state = security_db_state().await.unwrap();
    let pool = state.pool.clone();
    let (actor, session) = harness_user(&pool, "resolve-conflict", &[Role::Admin]).await;
    let (_, other) = harness_user(&pool, "other-reviewer", &[Role::Admin]).await;
    let original = get_runtime_settings(&pool).await.unwrap();
    let mock = Arc::new(tokio::sync::Mutex::new(
        json!({"id":1,"title":"old","tags":[],"correspondent":null,"document_type":null,"custom_fields":[]}),
    ));
    let app = Router::new()
        .route("/api/documents/{id}/", get(document).patch(patch))
        .route("/api/tags/", get(tags))
        .with_state(mock.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let secret = upsert_encrypted_secret(
        &pool,
        &state.config.secret_key,
        "resolution-paperless",
        &SecretString::from("fixture".to_owned()),
        actor,
    )
    .await
    .unwrap();
    let mut settings = original.clone();
    settings.paperless.base_url = format!("http://{addr}/");
    settings.paperless.token_secret_id = Some(secret);
    settings.paperless.active_archive.clear();
    settings.paperless.archive_profiles.clear();
    update_runtime_settings(&pool, &settings, actor)
        .await
        .unwrap();
    let mut baseline = archivist_apply::review_apply_baseline(
        &serde_json::from_value(mock.lock().await.clone()).unwrap(),
    );
    baseline["archive_identity"] = json!(settings.paperless.archive_identity().unwrap());
    let id: Uuid = sqlx::query_scalar("insert into review_items (paperless_document_id,stage,status,suggested_patch,validation_warnings,baseline) values (1,'metadata','pending',$1,'[]',$2) returning id")
        .bind(json!({"title":"suggestion"})).bind(baseline).fetch_one(&pool).await.unwrap();
    mock.lock().await["title"] = json!("manual change");
    mock.lock().await["correspondent"] = json!(7);
    let api = TestApi::new(state);
    let conflict = api
        .send(
            Method::POST,
            &format!("/api/reviews/{id}/approve"),
            &session,
            None,
        )
        .await;
    let context = api
        .send(
            Method::GET,
            &format!("/api/reviews/{id}/conflict-context"),
            &session,
            None,
        )
        .await;
    let token = context.body["resolution_token"]
        .as_str()
        .expect("snapshot token");
    assert_eq!(conflict.status, StatusCode::CONFLICT, "{}", conflict.body);
    assert_eq!(context.body["current_fields"]["title"], "manual change");
    let body = json!({"patch":{"title":"explicit replacement"},"resolution_token":token});
    let wrong_actor = api
        .send(
            Method::POST,
            &format!("/api/reviews/{id}/edit"),
            &other,
            Some(body.clone()),
        )
        .await;
    let wrong_review = api
        .send(
            Method::POST,
            &format!("/api/reviews/{}/edit", Uuid::now_v7()),
            &session,
            Some(body.clone()),
        )
        .await;
    let tampered = api
        .send(
            Method::POST,
            &format!("/api/reviews/{id}/edit"),
            &session,
            Some(json!({"patch":{"title":"bad"},"resolution_token":format!("invalid{token}")})),
        )
        .await;
    // Refreshing the displayed title must not silently acknowledge a changed
    // correspondent that was never shown in that snapshot.
    let unseen = api.send(Method::POST, &format!("/api/reviews/{id}/edit"), &session,
        Some(json!({"patch":{"title":"explicit replacement","correspondent":8},"resolution_token":token}))).await;
    assert_eq!(unseen.status, StatusCode::CONFLICT, "{}", unseen.body);
    assert_eq!(mock.lock().await["correspondent"], 7);
    let refreshed = api
        .send(
            Method::GET,
            &format!("/api/reviews/{id}/conflict-context"),
            &session,
            None,
        )
        .await;
    assert_eq!(refreshed.body["current_fields"]["correspondent"], 7);
    let body = json!({"patch":{"title":"explicit replacement"},"resolution_token":refreshed.body["resolution_token"]});
    mock.lock().await["title"] = json!("another manual change");
    let raced = api
        .send(
            Method::POST,
            &format!("/api/reviews/{id}/edit"),
            &session,
            Some(body.clone()),
        )
        .await;
    assert_eq!(wrong_actor.status, StatusCode::FORBIDDEN);
    assert_eq!(wrong_review.status, StatusCode::CONFLICT);
    assert_eq!(tampered.status, StatusCode::CONFLICT);
    assert_eq!(raced.status, StatusCode::CONFLICT, "{}", raced.body);
    assert_eq!(mock.lock().await["title"], "another manual change");
    // An earlier resolution is stale once that conflict has been reopened.
    let stale = api
        .send(
            Method::POST,
            &format!("/api/reviews/{id}/edit"),
            &session,
            Some(body),
        )
        .await;
    assert_eq!(stale.status, StatusCode::CONFLICT);
    let context = api
        .send(
            Method::GET,
            &format!("/api/reviews/{id}/conflict-context"),
            &session,
            None,
        )
        .await;
    let resolved = api.send(Method::POST, &format!("/api/reviews/{id}/edit"), &session, Some(json!({"patch":{"title":"explicit replacement"},"resolution_token":context.body["resolution_token"]}))).await;
    update_runtime_settings(&pool, &original, actor)
        .await
        .unwrap();
    server.abort();
    assert_eq!(resolved.status, StatusCode::OK, "{}", resolved.body);
    assert_eq!(mock.lock().await["title"], "explicit replacement");
}
