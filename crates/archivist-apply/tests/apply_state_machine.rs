use std::sync::Arc;

use archivist_apply::{
    ApplyExecution, ApplyRequest, ReviewApplyConflict, ReviewApplyPrecondition,
    ReviewTagOperations, apply_document, patch_hash, recover_review_apply_intents,
    resume_apply_source, review_apply_baseline_for_archive,
};
use archivist_core::DocumentPatch;
use archivist_db::{
    ApplyIntentInput, DbPool, connect, get_apply_intent, mark_apply_intent_confirmed,
    mark_apply_intent_in_flight, migrate, prepare_apply_intent,
};
use archivist_paperless::{PaperlessClient, PaperlessDocumentDetail};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use secrecy::SecretString;
use serde_json::{Value, json};
use sqlx::Executor;
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify};

#[derive(Clone)]
struct MockPaperless {
    base_url: String,
    document: Value,
    patch_count: usize,
    invalid_first_response: bool,
    patch_gate: Option<Arc<PatchGate>>,
}

#[derive(Default)]
struct PatchGate {
    started: Notify,
    finish: Notify,
    applied: Notify,
}

async fn get_document(
    State(state): State<Arc<Mutex<MockPaperless>>>,
    Path(_id): Path<i32>,
) -> Json<Value> {
    Json(state.lock().await.document.clone())
}

async fn patch_document(
    State(state): State<Arc<Mutex<MockPaperless>>>,
    Path(_id): Path<i32>,
    Json(patch): Json<Value>,
) -> Response {
    let gate = state.lock().await.patch_gate.clone();
    if let Some(gate) = &gate {
        gate.started.notify_one();
        gate.finish.notified().await;
    }
    let mut state = state.lock().await;
    state.patch_count += 1;
    let document = state.document.as_object_mut().expect("document object");
    for (key, value) in patch.as_object().expect("patch object") {
        document.insert(key.clone(), value.clone());
    }
    if let Some(gate) = gate {
        gate.applied.notify_one();
    }
    if state.invalid_first_response && state.patch_count == 1 {
        return (StatusCode::OK, "response-lost-after-commit").into_response();
    }
    Json(state.document.clone()).into_response()
}

async fn mock_client(invalid_first_response: bool) -> (PaperlessClient, Arc<Mutex<MockPaperless>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let address = listener.local_addr().expect("mock address");
    let state = Arc::new(Mutex::new(MockPaperless {
        base_url: format!("http://{address}/"),
        document: json!({
            "id": 1,
            "title": "old",
            "created": "2026-07-17",
            "modified": "2026-07-17T06:00:00Z",
            "content": "body",
            "tags": [1],
            "correspondent": null,
            "document_type": null,
            "custom_fields": [],
            "original_file_name": "doc.pdf"
        }),
        patch_count: 0,
        invalid_first_response,
        patch_gate: None,
    }));
    let app = Router::new()
        .route(
            "/api/documents/{id}/",
            get(get_document).patch(patch_document),
        )
        .with_state(state.clone());
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve mock");
    });
    let client = PaperlessClient::new(
        &format!("http://{address}/"),
        SecretString::from("test-token".to_owned()),
        5,
    )
    .expect("client");
    (client, state)
}

async fn fresh_pool() -> Option<DbPool> {
    let url = std::env::var("DATABASE_URL").ok()?;
    let pool = connect(&url, 10).await.expect("connect test database (DB integration tests share one database: run them serially with `-- --ignored --test-threads=1`, see scripts/verify/migration_smoke.sh)");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(
        "truncate paperless_apply_intents, review_items, pipeline_runs, document_inventory, audit_events, metrics_counters restart identity cascade",
    )
    .await
    .expect("truncate state-machine tables");
    Some(pool)
}

fn request(patch: DocumentPatch, client: &PaperlessClient) -> ApplyRequest {
    ApplyRequest {
        source: "worker_auto".to_owned(),
        source_key: "job:00000000-0000-0000-0000-000000000001".to_owned(),
        owner_type: "worker".to_owned(),
        owner_id: "worker-a".to_owned(),
        paperless_document_id: 1,
        run_id: None,
        job_id: None,
        review_id: None,
        patch,
        before: Some(json!({"title": "old"})),
        metadata: json!({"stage": "metadata", "archive_identity": client.archive_identity()}),
        review_revert_status: None,
        review_precondition: None,
        allow_custom_fields_fallback: false,
    }
}

fn title_patch() -> DocumentPatch {
    DocumentPatch {
        content: None,
        title: Some("new".to_owned()),
        tags: None,
        correspondent: None,
        document_type: None,
        created: None,
        custom_fields: None,
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn automatic_job_dispatch_rechecks_live_mode_before_writing() {
    use archivist_core::{ProcessingMode, Stage};
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let mut live = archivist_core::RuntimeSettings::default();
    live.paperless.base_url = state.lock().await.base_url.clone();
    // Pause governs selection. An explicitly queued job can still run.
    live.workflow.paused = true;
    for (mode, dry_run, metadata, write) in [
        (ProcessingMode::ManualReview, false, true, false),
        (ProcessingMode::FullAuto, true, true, false),
        (ProcessingMode::FullAuto, false, false, false),
        (ProcessingMode::FullAuto, false, true, true),
    ] {
        pool.execute("truncate paperless_apply_intents, document_inventory, pipeline_runs cascade")
            .await
            .unwrap();
        let run = archivist_db::create_run_with_jobs(
            &pool,
            1,
            &[Stage::Metadata],
            ProcessingMode::FullAuto,
            "manual",
            "test",
        )
        .await
        .unwrap();
        let mut planned = request(title_patch(), &client);
        let job = archivist_db::claim_jobs(&pool, 1, &planned.owner_id, 300)
            .await
            .unwrap()
            .pop()
            .unwrap();
        planned.run_id = Some(run);
        planned.job_id = Some(job.id);
        planned.source_key = format!("job:{}", job.id);
        // The setting changes while the worker is preparing the proposal.
        live.workflow.mode = mode;
        live.workflow.dry_run = dry_run;
        live.workflow.enabled_stages = if metadata {
            Stage::all_business_stages()
        } else {
            vec![Stage::Ocr]
        };
        sqlx::query(
            "insert into settings (key, value) values ('runtime', $1)
                     on conflict (key) do update set value = excluded.value",
        )
        .bind(json!(live))
        .execute(&pool)
        .await
        .unwrap();
        let result = apply_document(&pool, &client, planned).await;
        assert_eq!(
            state.lock().await.patch_count,
            usize::from(write),
            "{mode:?} dry_run={dry_run}"
        );
        if write {
            result.unwrap();
        } else {
            let error = result.expect_err("a manual decision is required");
            assert_eq!(
                error
                    .downcast_ref::<archivist_db::AutomaticWriteDisabled>()
                    .unwrap()
                    .dry_run,
                dry_run
            );
            let deferred: (i64, i64) = sqlx::query_as(
                "select count(*) filter (where event_type = 'document.patch_deferred' and outcome = 'skipped'),
                        count(*) filter (where event_type = 'document.patch_failed')
                 from audit_events where run_id = $1"
            ).bind(run).fetch_one(&pool).await.unwrap();
            assert_eq!(deferred, (1, 0));
            let pending: i64 = sqlx::query_scalar(
                "select count(*) from paperless_apply_intents where state in ('prepared', 'in_flight')"
            ).fetch_one(&pool).await.unwrap();
            assert_eq!(pending, 0);
        }
    }
    pool.execute("delete from settings where key = 'runtime'")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn confirmed_and_reconciled_changes_reach_inventory_without_waiting_for_sync() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    for ambiguous in [false, true] {
        let (client, state) = mock_client(ambiguous).await;
        let mut runtime = archivist_core::RuntimeSettings::default();
        runtime.paperless.base_url = state.lock().await.base_url.clone();
        runtime.workflow.tags.completion_processed = "Demo Done".into();
        sqlx::query(
            "insert into settings (key, value) values ('runtime', $1)
                     on conflict (key) do update set value = excluded.value",
        )
        .bind(json!(runtime))
        .execute(&pool)
        .await
        .unwrap();
        pool.execute(
            "truncate paperless_apply_intents, document_inventory, paperless_tags cascade;
             insert into paperless_tags (id, name, is_workflow)
                 values (1, 'Office', false), (3, 'Demo Done', true);
             insert into document_inventory (paperless_document_id, title, current_tags,
                 ocr_status, metadata_status, paperless_modified_at)
                 values (1, 'old', '{}', 'rejected', 'waiting_review', '2026-07-15T06:00:00Z')",
        )
        .await
        .unwrap();
        let patch = DocumentPatch {
            tags: Some(vec![3, 1]),
            created: Some("2026-06-01".into()),
            correspondent: Some(Some(15)),
            document_type: Some(Some(7)),
            ..title_patch()
        };
        let execution = apply_document(&pool, &client, request(patch, &client))
            .await
            .unwrap();
        assert_eq!(
            matches!(execution, ApplyExecution::Reconciled { .. }),
            ambiguous
        );
        let row: Value = sqlx::query_scalar(
            "select to_jsonb(d) from document_inventory d where paperless_document_id = 1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(row["title"], "new");
        assert_eq!(row["original_file_name"], "doc.pdf");
        assert_eq!(row["document_date"], "2026-06-01");
        assert_eq!(row["correspondent_id"], 15);
        assert_eq!(row["document_type_id"], 7);
        assert_eq!(row["current_tag_ids"], json!([3, 1]));
        assert_eq!(row["current_tags"], json!(["Demo Done", "Office"]));
        assert_eq!(row["has_full_completion_tag"], true);
        assert_eq!(row["complete"], true);
        // A confirmed write is not the transaction settling a job or a review.
        assert_eq!(row["ocr_status"], "rejected");
        assert_eq!(row["metadata_status"], "waiting_review");
        assert_eq!(state.lock().await.patch_count, 1);
        archivist_apply::update_document_tags(&pool, &client, 1, &[], &[3])
            .await
            .unwrap();
        let row: (bool, Vec<i32>) = sqlx::query_as(
            "select complete, current_tag_ids from document_inventory where paperless_document_id = 1"
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(row, (false, vec![1]));
        pool.execute("delete from settings where key = 'runtime'; truncate paperless_tags cascade")
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn review_conflict_reads_latest_document_but_never_creates_an_intent_or_patches() {
    let (client, state) = mock_client(false).await;
    let original: PaperlessDocumentDetail =
        serde_json::from_value(state.lock().await.document.clone()).expect("original document");
    let patch = title_patch();
    let baseline = review_apply_baseline_for_archive(&original, &client);
    state.lock().await.document["title"] = json!("newer manual title");
    let pool = fresh_pool().await.expect("disposable PostgreSQL");
    let mut request = request(patch, &client);
    request.review_precondition = Some(ReviewApplyPrecondition {
        baseline,
        tag_operations: ReviewTagOperations::default(),
    });

    let error = apply_document(&pool, &client, request)
        .await
        .expect_err("manual title must conflict");
    let conflict = error
        .downcast_ref::<ReviewApplyConflict>()
        .expect("typed review conflict");
    assert_eq!(conflict.fields(), &["title".to_owned()]);
    assert_eq!(state.lock().await.patch_count, 0);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn unchanged_business_tags_are_not_counted_as_a_metadata_write() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let original = client.get_document(1).await.unwrap();
    let mut planned = request(
        serde_json::from_value(json!({"tags": [1, 2]})).unwrap(),
        &client,
    );
    planned.review_precondition = Some(ReviewApplyPrecondition {
        baseline: review_apply_baseline_for_archive(&original, &client),
        tag_operations: ReviewTagOperations {
            additions: vec![100],
            removals: vec![],
        },
    });
    // The suggestion was already accepted directly in Paperless.
    state.lock().await.document["tags"] = json!([1, 2]);
    let applied = apply_document(&pool, &client, planned).await.unwrap();
    let flags: Value =
        sqlx::query_scalar("select metadata from paperless_apply_intents where attempt_id = $1")
            .bind(applied.attempt_id())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(flags["business_tags"], false);
    assert_eq!(state.lock().await.document["tags"], json!([1, 2, 100]));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn automatic_apply_merges_changes_made_while_the_model_was_running() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let original = client.get_document(1).await.unwrap();
    let mut planned = request(
        serde_json::from_value(json!({"tags": [1, 2]})).unwrap(),
        &client,
    );
    planned.review_precondition = Some(ReviewApplyPrecondition {
        baseline: review_apply_baseline_for_archive(&original, &client),
        tag_operations: ReviewTagOperations {
            additions: vec![100],
            removals: vec![],
        },
    });
    // The operator removed 1 and added 3 after the model saw [1].
    state.lock().await.document["tags"] = json!([3]);
    apply_document(&pool, &client, planned).await.unwrap();
    let state = state.lock().await;
    assert_eq!(state.document["tags"], json!([2, 3, 100]));
    assert_eq!(state.patch_count, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn ambiguous_success_is_reconciled_and_never_patched_twice() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(true).await;
    let request = request(title_patch(), &client);

    let first = apply_document(&pool, &client, request.clone())
        .await
        .expect("reconcile ambiguous response");
    assert!(matches!(first, ApplyExecution::Reconciled { .. }));
    let replay = apply_document(&pool, &client, request)
        .await
        .expect("replay confirmed state");
    assert!(matches!(replay, ApplyExecution::Reconciled { .. }));
    assert_eq!(state.lock().await.patch_count, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn existing_in_flight_mismatch_fails_without_blind_patch() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let request = request(title_patch(), &client);
    let hash = patch_hash(&request.patch).expect("hash");
    let intent = prepare_apply_intent(
        &pool,
        &ApplyIntentInput {
            source: request.source.clone(),
            source_key: request.source_key.clone(),
            owner_type: request.owner_type.clone(),
            owner_id: request.owner_id.clone(),
            paperless_document_id: request.paperless_document_id,
            run_id: request.run_id,
            job_id: request.job_id,
            review_id: request.review_id,
            patch_hash: hash,
            patch: serde_json::to_value(&request.patch).expect("patch JSON"),
            before: request.before.clone(),
            metadata: request.metadata.clone(),
            review_revert_status: None,
        },
    )
    .await
    .expect("prepare");
    assert!(
        mark_apply_intent_in_flight(&pool, intent.attempt_id, "dead-worker")
            .await
            .expect("mark in flight")
    );

    let error = apply_document(&pool, &client, request)
        .await
        .expect_err("mismatch must stop");
    assert!(error.to_string().contains("ambiguous"));
    assert_eq!(state.lock().await.patch_count, 0);
    assert_eq!(
        get_apply_intent(&pool, intent.attempt_id)
            .await
            .expect("get")
            .expect("intent")
            .state,
        "failed"
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn confirmed_job_is_resumed_after_lease_change_without_second_patch() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let request = request(title_patch(), &client);

    let first = apply_document(&pool, &client, request.clone())
        .await
        .expect("initial apply");
    assert!(matches!(first, ApplyExecution::Confirmed { .. }));
    let replay = resume_apply_source(&pool, &client, &request.source_key)
        .await
        .expect("resume source")
        .expect("recoverable intent");
    assert!(matches!(replay, ApplyExecution::Confirmed { .. }));
    assert_eq!(state.lock().await.patch_count, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn confirmed_human_intent_finalizes_local_review_after_restart() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let actor_id = uuid::Uuid::now_v7();
    sqlx::query("insert into users (id, username, password_hash) values ($1, $2, 'test-hash')")
        .bind(actor_id)
        .bind(format!("reviewer-{actor_id}"))
        .execute(&pool)
        .await
        .expect("insert review actor");
    let run_id: uuid::Uuid = sqlx::query_scalar(
        r#"
        insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages)
        values (1, 'manual_review', 'ai-process', 'waiting_review', '["metadata"]'::jsonb)
        returning id
        "#,
    )
    .fetch_one(&pool)
    .await
    .expect("insert run");
    let review_id: uuid::Uuid = sqlx::query_scalar(
        r#"
        insert into review_items (
          run_id, paperless_document_id, stage, status,
          suggested_patch, validation_warnings, reviewed_at
        )
        values ($1, 1, 'metadata', 'applying', '{"title":"new"}'::jsonb, '[]'::jsonb, now())
        returning id
        "#,
    )
    .bind(run_id)
    .fetch_one(&pool)
    .await
    .expect("insert review");
    let (client, state) = mock_client(false).await;
    let request = ApplyRequest {
        source: "human_review".to_owned(),
        source_key: format!("review:{review_id}"),
        owner_type: "user".to_owned(),
        owner_id: actor_id.to_string(),
        paperless_document_id: 1,
        run_id: Some(run_id),
        job_id: None,
        review_id: Some(review_id),
        patch: title_patch(),
        before: Some(json!({"title": "old"})),
        metadata: json!({"stage": "metadata", "archive_identity": client.archive_identity()}),
        review_revert_status: Some("approved".to_owned()),
        review_precondition: None,
        allow_custom_fields_fallback: false,
    };
    let intent = prepare_apply_intent(
        &pool,
        &ApplyIntentInput {
            source: request.source.clone(),
            source_key: request.source_key.clone(),
            owner_type: request.owner_type.clone(),
            owner_id: request.owner_id.clone(),
            paperless_document_id: request.paperless_document_id,
            run_id: request.run_id,
            job_id: request.job_id,
            review_id: request.review_id,
            patch_hash: patch_hash(&request.patch).expect("hash"),
            patch: serde_json::to_value(&request.patch).expect("patch JSON"),
            before: request.before.clone(),
            metadata: request.metadata.clone(),
            review_revert_status: request.review_revert_status.clone(),
        },
    )
    .await
    .expect("prepare");
    assert!(
        mark_apply_intent_in_flight(&pool, intent.attempt_id, &request.owner_id)
            .await
            .expect("start")
    );
    assert!(
        mark_apply_intent_confirmed(
            &pool,
            intent.attempt_id,
            &request.owner_id,
            Some(json!({"title": "new"})),
            8,
        )
        .await
        .expect("confirm")
    );

    let (other_archive, other_state) = mock_client(false).await;
    let foreign = recover_review_apply_intents(&pool, &other_archive, 10)
        .await
        .unwrap();
    assert_eq!(
        foreign.examined, 0,
        "another archive must not finalize this review"
    );
    assert_eq!(other_state.lock().await.patch_count, 0);
    let summary = recover_review_apply_intents(&pool, &client, 10)
        .await
        .expect("recover review intents");
    assert_eq!(summary.applied, 1);
    assert_eq!(state.lock().await.patch_count, 0);
    let status: String = sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("review status");
    assert_eq!(status, "applied");
    assert_eq!(
        get_apply_intent(&pool, intent.attempt_id)
            .await
            .expect("get intent")
            .expect("intent")
            .state,
        "finalized"
    );
}

/// Paperless whose first PATCH answers 503 without applying anything (a
/// proxy/gateway error in front of a healthy instance). #389
async fn transient_failure_mock() -> (PaperlessClient, Arc<Mutex<MockPaperless>>) {
    async fn flaky_patch(
        State(state): State<Arc<Mutex<MockPaperless>>>,
        Path(id): Path<i32>,
        Json(patch): Json<Value>,
    ) -> Response {
        let first = {
            let mut guard = state.lock().await;
            guard.patch_count += 1;
            guard.patch_count == 1
        };
        if first {
            return (StatusCode::SERVICE_UNAVAILABLE, "upstream unavailable").into_response();
        }
        state.lock().await.patch_count -= 1;
        patch_document(State(state), Path(id), Json(patch)).await
    }

    let (_, state) = mock_client(false).await;
    let app = Router::new()
        .route("/api/documents/{id}/", get(get_document).patch(flaky_patch))
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let address = listener.local_addr().expect("mock address");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve mock");
    });
    let client = PaperlessClient::new(
        &format!("http://{address}/"),
        SecretString::from("test-token".to_owned()),
        5,
    )
    .expect("client");
    (client, state)
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn transient_patch_failure_keeps_the_same_patch_retryable() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = transient_failure_mock().await;
    let request = request(title_patch(), &client);

    let error = apply_document(&pool, &client, request.clone())
        .await
        .expect_err("503 must surface as an error");
    assert!(error.to_string().contains("will be retried"), "{error:#}");
    assert!(
        error
            .downcast_ref::<archivist_paperless::PaperlessError>()
            .is_some_and(archivist_paperless::PaperlessError::is_transient)
    );
    let hash = patch_hash(&request.patch).expect("hash");
    let state_after_failure: String = sqlx::query_scalar(
        "select state from paperless_apply_intents where source_key = $1 and patch_hash = $2",
    )
    .bind(&request.source_key)
    .bind(&hash)
    .fetch_one(&pool)
    .await
    .expect("intent state");
    assert_eq!(
        state_after_failure, "prepared",
        "a transient failure must not block the patch terminally"
    );

    let retried = apply_document(&pool, &client, request)
        .await
        .expect("the same patch applies on retry");
    assert!(matches!(retried, ApplyExecution::Confirmed { .. }));
    let guard = state.lock().await;
    assert_eq!(guard.patch_count, 2);
    assert_eq!(guard.document["title"], "new");
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn prepared_retry_does_not_overwrite_an_intervening_edit() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = transient_failure_mock().await;
    let request = request(title_patch(), &client);
    let error = apply_document(&pool, &client, request.clone())
        .await
        .unwrap_err();
    assert!(
        error
            .downcast_ref::<archivist_paperless::PaperlessError>()
            .unwrap()
            .is_transient()
    );
    state.lock().await.document["title"] = json!("manual");
    let error = resume_apply_source(&pool, &client, &request.source_key)
        .await
        .unwrap_err();
    assert!(error.is::<ReviewApplyConflict>());
    let state = state.lock().await;
    assert_eq!(state.patch_count, 1);
    assert_eq!(state.document["title"], "manual");
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn review_recovery_reports_conflict_and_releases_only_its_own_claim() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let request = human_review_request(&pool, &client).await;
    prepare_request(&pool, &request, &client).await;
    state.lock().await.document["title"] = json!("manual");
    let sweep = recover_review_apply_intents(&pool, &client, 10)
        .await
        .unwrap();
    assert_eq!(sweep.failed_settled, 1);
    let row: (String, Value) =
        sqlx::query_as("select status, conflict_fields from review_items where id=$1")
            .bind(request.review_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(row, ("pending".to_owned(), json!(["title"])));
    assert_eq!(state.lock().await.patch_count, 0);
}

async fn human_review_request(pool: &DbPool, client: &PaperlessClient) -> ApplyRequest {
    let actor_id = uuid::Uuid::now_v7();
    sqlx::query("insert into users (id, username, password_hash) values ($1, $2, 'test-hash')")
        .bind(actor_id)
        .bind(format!("reviewer-{actor_id}"))
        .execute(pool)
        .await
        .expect("review actor");
    let review_id = sqlx::query_scalar(
        "insert into review_items (paperless_document_id, stage, status, suggested_patch, validation_warnings, reviewed_at) values (1, 'metadata', 'applying', '{\"title\":\"new\"}', '[]', now()) returning id",
    ).fetch_one(pool).await.expect("review");
    ApplyRequest {
        source: "human_review".to_owned(),
        source_key: format!("review:{review_id}"),
        owner_type: "user".to_owned(),
        owner_id: actor_id.to_string(),
        review_id: Some(review_id),
        review_revert_status: Some("pending".to_owned()),
        ..request(title_patch(), client)
    }
}

async fn prepare_request(
    pool: &DbPool,
    request: &ApplyRequest,
    client: &PaperlessClient,
) -> uuid::Uuid {
    let mut metadata = request.metadata.clone();
    let document = client
        .get_document(request.paperless_document_id)
        .await
        .unwrap();
    metadata["dispatch_baseline"] = archivist_apply::review_apply_baseline(&document);
    prepare_apply_intent(
        pool,
        &ApplyIntentInput {
            source: request.source.clone(),
            source_key: request.source_key.clone(),
            owner_type: request.owner_type.clone(),
            owner_id: request.owner_id.clone(),
            paperless_document_id: request.paperless_document_id,
            run_id: request.run_id,
            job_id: request.job_id,
            review_id: request.review_id,
            patch_hash: patch_hash(&request.patch).expect("hash"),
            patch: serde_json::to_value(&request.patch).expect("patch"),
            before: request.before.clone(),
            metadata,
            review_revert_status: request.review_revert_status.clone(),
        },
    )
    .await
    .expect("prepare intent")
    .attempt_id
}

async fn wait_for(signal: &Notify) {
    tokio::time::timeout(std::time::Duration::from_secs(5), signal.notified())
        .await
        .expect("mock Paperless reached the expected request phase");
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn recovery_does_not_fail_a_live_review_patch() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let request = human_review_request(&pool, &client).await;
    let source_key = request.source_key.clone();
    let gate = Arc::new(PatchGate::default());
    state.lock().await.patch_gate = Some(gate.clone());
    let task_pool = pool.clone();
    let task_client = client.clone();
    let apply =
        tokio::spawn(async move { apply_document(&task_pool, &task_client, request).await });
    wait_for(&gate.started).await;

    // Paperless still returns the old title while the API's PATCH is alive.
    let sweep = recover_review_apply_intents(&pool, &client, 10)
        .await
        .expect("sweep");
    assert_eq!(sweep.examined, 1);
    assert_eq!(sweep.deferred, 1);
    assert_eq!(sweep.failed_settled, 0);
    let intent = archivist_db::get_recoverable_apply_intent_by_source_key(&pool, &source_key)
        .await
        .expect("intent")
        .expect("active intent");
    assert_eq!(intent.state, "in_flight");

    gate.finish.notify_one();
    assert!(matches!(
        apply.await.expect("join").expect("apply"),
        ApplyExecution::Confirmed { .. }
    ));
    let sweep = recover_review_apply_intents(&pool, &client, 10)
        .await
        .expect("settle");
    assert_eq!(sweep.applied, 1);
    assert_eq!(state.lock().await.patch_count, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn concurrent_recovery_workers_do_not_take_over_each_others_patch() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let request = human_review_request(&pool, &client).await;
    prepare_request(&pool, &request, &client).await;
    let gate = Arc::new(PatchGate::default());
    state.lock().await.patch_gate = Some(gate.clone());
    let task_pool = pool.clone();
    let task_client = client.clone();
    let first =
        tokio::spawn(
            async move { recover_review_apply_intents(&task_pool, &task_client, 10).await },
        );
    wait_for(&gate.started).await;

    let second = recover_review_apply_intents(&pool, &client, 10)
        .await
        .expect("competing recovery");
    assert_eq!(second.deferred, 1);
    assert_eq!(second.failed_settled, 0);
    gate.finish.notify_one();
    assert_eq!(
        first.await.expect("join").expect("first recovery").applied,
        1
    );
    assert_eq!(state.lock().await.patch_count, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn cancelled_execution_releases_ownership_and_recovers_without_second_patch() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let request = human_review_request(&pool, &client).await;
    let source_key = request.source_key.clone();
    let gate = Arc::new(PatchGate::default());
    state.lock().await.patch_gate = Some(gate.clone());
    let task_pool = pool.clone();
    let task_client = client.clone();
    let apply =
        tokio::spawn(async move { apply_document(&task_pool, &task_client, request).await });
    wait_for(&gate.started).await;
    let intent = archivist_db::get_recoverable_apply_intent_by_source_key(&pool, &source_key)
        .await
        .expect("intent")
        .expect("active intent");
    // Block local confirmation while letting the remote PATCH commit, so
    // cancellation occurs precisely between the HTTP and database writes.
    let mut confirmation_fence = pool.begin().await.expect("confirmation fence");
    sqlx::query("select attempt_id from paperless_apply_intents where attempt_id = $1 for update")
        .bind(intent.attempt_id)
        .fetch_one(&mut *confirmation_fence)
        .await
        .expect("lock intent");
    gate.finish.notify_one();
    wait_for(&gate.applied).await;
    apply.abort();
    assert!(apply.await.expect_err("cancelled task").is_cancelled());
    confirmation_fence
        .rollback()
        .await
        .expect("release confirmation fence");

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let sweep = recover_review_apply_intents(&pool, &client, 10)
                .await
                .expect("recovery");
            if sweep.applied == 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("session lock released after cancellation");
    assert_eq!(state.lock().await.patch_count, 1);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn recovery_preserves_null_clears_and_uses_only_one_pool_connection() {
    let Some(pool) = fresh_pool().await else {
        return;
    };
    let (client, state) = mock_client(false).await;
    let mut request = human_review_request(&pool, &client).await;
    request.patch.correspondent = Some(None);
    request.patch.document_type = Some(None);
    state.lock().await.document["correspondent"] = json!(7);
    state.lock().await.document["document_type"] = json!(9);
    prepare_request(&pool, &request, &client).await;
    let single = connect(&std::env::var("DATABASE_URL").expect("database URL"), 1)
        .await
        .expect("single connection pool");

    let sweep = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        recover_review_apply_intents(&single, &client, 10),
    )
    .await
    .expect("no second connection required")
    .expect("recovery");
    assert_eq!(sweep.applied, 1);
    let state = state.lock().await;
    assert_eq!(state.document["correspondent"], Value::Null);
    assert_eq!(state.document["document_type"], Value::Null);
    assert_eq!(state.patch_count, 1);
}

/// Different review IDs still share the document fence; retry re-reads tags
/// after the first PATCH instead of merging against a stale snapshot (#460).
#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn sibling_reviews_preserve_tags_after_a_busy_document_retry() {
    let pool = fresh_pool().await.unwrap();
    let (client, state) = mock_client(false).await;
    let original: PaperlessDocumentDetail =
        serde_json::from_value(state.lock().await.document.clone()).unwrap();
    let baseline = review_apply_baseline_for_archive(&original, &client);
    let gate = Arc::new(PatchGate::default());
    state.lock().await.patch_gate = Some(gate.clone());
    let mut first = request(
        serde_json::from_value(json!({"tags":[1,2]})).unwrap(),
        &client,
    );
    first.source_key = "review:tags".into();
    first.review_precondition = Some(ReviewApplyPrecondition {
        baseline: baseline.clone(),
        tag_operations: ReviewTagOperations {
            additions: vec![100],
            removals: vec![],
        },
    });
    let mut second = request(title_patch(), &client);
    second.source_key = "review:title".into();
    second.review_precondition = Some(ReviewApplyPrecondition {
        baseline,
        tag_operations: ReviewTagOperations {
            additions: vec![100],
            removals: vec![],
        },
    });
    let task_pool = pool.clone();
    let task_client = client.clone();
    let task = tokio::spawn(async move { apply_document(&task_pool, &task_client, first).await });
    tokio::time::timeout(std::time::Duration::from_secs(5), gate.started.notified())
        .await
        .unwrap();
    // A reconciliation tick must not read an old tags array while a review
    // is replacing it. Retrying after the review must preserve both changes.
    let maintenance = archivist_apply::update_document_tags(&pool, &client, 1, &[101], &[])
        .await
        .unwrap_err();
    assert!(maintenance.is::<archivist_apply::ApplySourceBusy>());
    let busy = apply_document(&pool, &client, second.clone())
        .await
        .unwrap_err();
    assert!(busy.is::<archivist_apply::ApplySourceBusy>());
    gate.finish.notify_one();
    task.await.unwrap().unwrap();
    state.lock().await.patch_gate = None;
    archivist_apply::update_document_tags(&pool, &client, 1, &[101], &[])
        .await
        .unwrap();
    apply_document(&pool, &client, second).await.unwrap();
    let state = state.lock().await;
    assert_eq!(state.document["tags"], json!([1, 2, 100, 101]));
    assert_eq!(state.document["title"], "new");
    assert_eq!(state.patch_count, 3);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn intents_and_legacy_reviews_cannot_cross_archives() {
    let pool = fresh_pool().await.unwrap();
    let (client_a, _) = mock_client(false).await;
    let (client_b, state_b) = mock_client(false).await;
    let applied = request(title_patch(), &client_a);
    apply_document(&pool, &client_a, applied.clone())
        .await
        .unwrap();
    let error = resume_apply_source(&pool, &client_b, &applied.source_key)
        .await
        .unwrap_err();
    assert!(error.is::<archivist_apply::ApplyArchiveMismatch>());
    // Even a proved-failed, finalized attempt may not have its binding
    // overwritten when the same source/hash is retried against another URL.
    sqlx::query("update paperless_apply_intents set state = 'failed', finalized_at = now() where source_key = $1")
        .bind(&applied.source_key).execute(&pool).await.unwrap();
    let error = apply_document(&pool, &client_b, request(title_patch(), &client_b))
        .await
        .unwrap_err();
    assert!(
        error.is::<archivist_apply::ApplyArchiveMismatch>(),
        "{error:#}"
    );
    let mut legacy = request(title_patch(), &client_b);
    legacy.source_key = "review:legacy".into();
    legacy.review_precondition = Some(ReviewApplyPrecondition {
        baseline: json!({"tags": []}),
        tag_operations: ReviewTagOperations::default(),
    });
    assert!(
        apply_document(&pool, &client_b, legacy)
            .await
            .unwrap_err()
            .is::<archivist_apply::ApplyArchiveMismatch>()
    );
    assert_eq!(state_b.lock().await.patch_count, 0);
}
