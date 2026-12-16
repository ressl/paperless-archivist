//! DB-required integration test: the review-apply path claims a row into the
//! intermediate `applying` status so two concurrent applies (or an operator
//! racing the autopilot drain) cannot both PATCH Paperless. Also covers the
//! stranded-`applying` recovery sweep. #253.
//!
//! Run locally with `DATABASE_URL=postgres://... cargo test -p archivist-db -- --ignored`.

use archivist_core::Stage;
use archivist_db::{
    ApplyIntentInput, DbPool, claim_pending_review_for_autopilot_drain, claim_review_for_apply,
    connect, fail_apply_intent, finalize_apply_intent, get_apply_intent,
    list_recoverable_review_apply_intents, mark_apply_intent_confirmed,
    mark_apply_intent_in_flight, migrate, prepare_apply_intent, reconcile_apply_intent,
    reset_stale_applying_reviews, revert_review_from_applying,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::Executor;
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
        r#"truncate paperless_apply_intents, review_items, pipeline_runs, document_inventory, audit_events, metrics_counters restart identity cascade;"#,
    )
    .await
    .expect("truncate test tables");
    Some((guard, pool))
}

fn intent_input(review_id: Uuid) -> ApplyIntentInput {
    ApplyIntentInput {
        source: "human_review".to_owned(),
        source_key: format!("review:{review_id}"),
        owner_type: "user".to_owned(),
        owner_id: "operator-1".to_owned(),
        paperless_document_id: 1,
        run_id: None,
        job_id: None,
        review_id: Some(review_id),
        patch_hash: "sha256:stable".to_owned(),
        patch: json!({"title": "x"}),
        before: Some(json!({"title": "old"})),
        metadata: json!({"stage": "metadata"}),
        review_revert_status: Some("approved".to_owned()),
    }
}

async fn seed_review(pool: &DbPool, status: &str) -> Uuid {
    let run_id: Uuid = sqlx::query_scalar(
        r#"
        insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages)
        values (1, 'full_auto', 'ai-process', 'waiting_review', '[]'::jsonb)
        returning id
        "#,
    )
    .fetch_one(pool)
    .await
    .expect("insert run");
    sqlx::query_scalar(
        r#"
        insert into review_items (run_id, paperless_document_id, stage, status, suggested_patch, validation_warnings, baseline)
        values ($1, 1, $2, $3, '{"title":"x"}'::jsonb, '[]'::jsonb, '{"archive_identity":"test"}')
        returning id
        "#,
    )
    .bind(run_id)
    .bind(Stage::Metadata.to_string())
    .bind(status)
    .fetch_one(pool)
    .await
    .expect("insert review item")
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn a_delayed_prepare_or_release_cannot_take_over_a_new_review_claim() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "approved").await;
    let first = claim_review_for_apply(&pool, review_id)
        .await
        .unwrap()
        .unwrap();
    let mut input = intent_input(review_id);
    input.metadata["apply_claim_id"] = json!(first.apply_claim_id);
    sqlx::query(
        "update review_items set reviewed_at = now() - interval '10 minutes' where id = $1",
    )
    .bind(review_id)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(reset_stale_applying_reviews(&pool, 300).await.unwrap(), 1);
    let second = claim_pending_review_for_autopilot_drain(&pool, "test", review_id)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(first.apply_claim_id, second.apply_claim_id);
    assert!(prepare_apply_intent(&pool, &input).await.is_err());
    assert!(
        !archivist_db::release_review_claim(
            &pool,
            review_id,
            first.apply_claim_id,
            "pending",
            None,
            None
        )
        .await
        .unwrap()
    );
    let current: (String, Uuid) =
        sqlx::query_as("select status, apply_claim_id from review_items where id = $1")
            .bind(review_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        current,
        ("applying".to_owned(), second.apply_claim_id.unwrap())
    );
    let intents: i64 =
        sqlx::query_scalar("select count(*) from paperless_apply_intents where review_id = $1")
            .bind(review_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(intents, 0);
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn concurrent_apply_claims_are_mutually_exclusive() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "approved").await;

    // First claim wins and carries the prior status; second sees nothing.
    let first = claim_review_for_apply(&pool, review_id)
        .await
        .expect("first claim");
    let second = claim_review_for_apply(&pool, review_id)
        .await
        .expect("second claim");
    assert!(first.is_some());
    assert_eq!(first.unwrap().status, "approved");
    assert!(
        second.is_none(),
        "second concurrent apply must be fenced out"
    );

    let status: String = sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("status");
    assert_eq!(status, "applying");

    // A failed PATCH reverts to the prior status for retry.
    revert_review_from_applying(&pool, review_id, "approved")
        .await
        .expect("revert");
    let status: String = sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("status");
    assert_eq!(status, "approved");
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn changing_mode_defers_only_unsent_reviews_and_allows_a_later_decision() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "pending").await;
    let mut input = intent_input(review_id);
    input.source = "autopilot_drain".into();
    input.owner_type = "worker".into();
    input.review_revert_status = Some("pending".into());
    for dispatched in [false, true] {
        let claim = claim_pending_review_for_autopilot_drain(&pool, "test", review_id)
            .await
            .unwrap()
            .expect("unattempted writes remain eligible");
        input.metadata["apply_claim_id"] = json!(claim.apply_claim_id);
        let attempt = prepare_apply_intent(&pool, &input).await.unwrap();
        assert_eq!(attempt.state, "prepared");
        assert!(attempt.metadata.get("automatic_deferred").is_none());
        if dispatched {
            assert!(
                mark_apply_intent_in_flight(&pool, attempt.attempt_id, &input.owner_id)
                    .await
                    .unwrap()
            );
        }
        assert_eq!(
            archivist_db::defer_automatic_apply(&pool, attempt.attempt_id, &input.owner_id)
                .await
                .unwrap(),
            !dispatched
        );
        if dispatched {
            assert!(
                fail_apply_intent(
                    &pool,
                    attempt.attempt_id,
                    &input.owner_id,
                    "rejected by Paperless"
                )
                .await
                .unwrap()
            );
        }
        assert!(
            archivist_db::release_review_claim(
                &pool,
                review_id,
                claim.apply_claim_id,
                "pending",
                None,
                None
            )
            .await
            .unwrap()
        );
    }
    assert!(
        claim_pending_review_for_autopilot_drain(&pool, "test", review_id)
            .await
            .unwrap()
            .is_none(),
        "a genuine failed PATCH requires operator review"
    );
    let counts: (i64, i64) = sqlx::query_as(
        "select count(*) filter (where event_type = 'document.patch_deferred'),
                count(*) filter (where event_type = 'document.patch_failed')
           from audit_events",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, (1, 1));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn autopilot_drain_claims_into_applying_and_blocks_human_apply() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "pending").await;

    // The drain claims pending -> applying; a human apply cannot then claim it.
    let drained = claim_pending_review_for_autopilot_drain(&pool, "test", review_id)
        .await
        .expect("drain claim");
    assert!(drained.is_some());
    let human = claim_review_for_apply(&pool, review_id)
        .await
        .expect("human claim");
    assert!(human.is_none(), "human apply must not race the drain");

    let status: String = sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("status");
    assert_eq!(status, "applying");
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn stale_applying_rows_are_recovered() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "approved").await;
    claim_review_for_apply(&pool, review_id)
        .await
        .expect("claim");
    // Backdate the claim so it counts as stranded.
    sqlx::query(
        "update review_items set reviewed_at = now() - interval '10 minutes' where id = $1",
    )
    .bind(review_id)
    .execute(&pool)
    .await
    .expect("backdate");

    let recovered = reset_stale_applying_reviews(&pool, 300)
        .await
        .expect("sweep");
    assert_eq!(recovered, 1);
    let status: String = sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("status");
    assert_eq!(status, "pending");
}

async fn begin_document_write(pool: &DbPool, stage: Stage, patch: serde_json::Value) -> Uuid {
    let review_id = sqlx::query_scalar(
        "insert into review_items (paperless_document_id, stage, status, suggested_patch, validation_warnings)
         values (1, $1, 'approved', $2, '[]') returning id",
    ).bind(stage.to_string()).bind(&patch).fetch_one(pool).await.unwrap();
    let mut input = intent_input(review_id);
    input.patch = patch;
    input.metadata = json!({"stage": stage});
    let intent = prepare_apply_intent(pool, &input).await.unwrap();
    assert!(
        mark_apply_intent_in_flight(pool, intent.attempt_id, &input.owner_id)
            .await
            .unwrap()
    );
    intent.attempt_id
}

async fn inventory_ocr(pool: &DbPool) -> (Option<String>, Option<String>) {
    sqlx::query_as(
        "select ocr_body, ocr_content_hash from document_inventory where paperless_document_id = 1",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn confirmed_edits_and_reconciled_writes_index_only_the_applied_ocr() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    pool.execute(
        "insert into document_inventory (paperless_document_id, ocr_body, ocr_content_hash)
        values (1, 'Existing accepted text', 'old')",
    )
    .await
    .unwrap();
    let original = inventory_ocr(&pool).await;
    let first = begin_document_write(&pool, Stage::Ocr, json!({"content": "Edited text"})).await;
    assert_eq!(inventory_ocr(&pool).await, original);
    let text = "Edited text – Winterquartalsrechnung";
    assert!(
        mark_apply_intent_confirmed(
            &pool,
            first,
            "operator-1",
            Some(json!({"id":1, "content":text})),
            12
        )
        .await
        .unwrap()
    );
    let expected = |body: &str| {
        (
            Some(body.to_owned()),
            Some(hex::encode(Sha256::digest(body.as_bytes()))),
        )
    };
    assert_eq!(inventory_ocr(&pool).await, expected(text));
    let found: bool = sqlx::query_scalar(
        "select ocr_body_tsv @@ websearch_to_tsquery('simple', 'Winterquartalsrechnung')
           from document_inventory where paperless_document_id = 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(found);
    assert!(finalize_apply_intent(&pool, first).await.unwrap());

    let metadata = begin_document_write(&pool, Stage::Metadata, json!({"title":"new title"})).await;
    assert!(
        mark_apply_intent_confirmed(
            &pool,
            metadata,
            "operator-1",
            Some(json!({"id":1,"content":""})),
            3
        )
        .await
        .unwrap()
    );
    assert_eq!(inventory_ocr(&pool).await, expected(text));
    assert!(finalize_apply_intent(&pool, metadata).await.unwrap());

    let latest = "Confirmed on retry";
    let second = begin_document_write(&pool, Stage::Ocr, json!({"content":latest})).await;
    assert!(
        reconcile_apply_intent(
            &pool,
            second,
            "worker",
            Some(json!({"id":1,"content":latest}))
        )
        .await
        .unwrap()
    );
    assert!(
        !mark_apply_intent_confirmed(&pool, first, "operator-1", Some(json!({"content":text})), 0)
            .await
            .unwrap()
    );
    assert_eq!(inventory_ocr(&pool).await, expected(latest));
    assert!(finalize_apply_intent(&pool, second).await.unwrap());

    let incomplete =
        begin_document_write(&pool, Stage::Ocr, json!({"content":"Posted text"})).await;
    assert!(
        mark_apply_intent_confirmed(&pool, incomplete, "operator-1", Some(json!({"id":1})), 2)
            .await
            .unwrap()
    );
    assert_eq!(inventory_ocr(&pool).await, expected("Posted text"));
    assert!(finalize_apply_intent(&pool, incomplete).await.unwrap());

    // An unchanged text can be omitted from the outgoing patch.
    let unchanged = begin_document_write(&pool, Stage::Ocr, json!({"tags":[13]})).await;
    assert!(
        mark_apply_intent_confirmed(
            &pool,
            unchanged,
            "operator-1",
            Some(json!({"content":latest})),
            2
        )
        .await
        .unwrap()
    );
    assert_eq!(inventory_ocr(&pool).await, expected(latest));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn a_text_too_large_for_tsvector_replaces_the_hash_and_retires_the_stale_index() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    pool.execute(
        "insert into document_inventory (paperless_document_id, ocr_body, ocr_content_hash)
        values (1, 'Previously indexed', 'old')",
    )
    .await
    .unwrap();
    let text = (1..=100_000)
        .map(|i| format!("doc{i} "))
        .collect::<String>();
    let attempt = begin_document_write(&pool, Stage::Ocr, json!({"content":text})).await;
    assert!(
        mark_apply_intent_confirmed(&pool, attempt, "operator-1", None, 3)
            .await
            .unwrap()
    );
    assert_eq!(
        inventory_ocr(&pool).await,
        (None, Some(hex::encode(Sha256::digest(text.as_bytes()))))
    );
    assert!(finalize_apply_intent(&pool, attempt).await.unwrap());
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn old_ocr_proposals_are_repaired_only_with_matching_archive_run_and_text() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let archive = archivist_db::get_runtime_settings(&pool)
        .await
        .unwrap()
        .paperless
        .archive_identity()
        .unwrap();
    let empty = format!("sha256:{}", hex::encode(Sha256::digest(b"\"\"")));
    let draft_hash = hex::encode(Sha256::digest(b"draft"));
    // Includes more than one repair batch. Rows 2–7 model ambiguous cases.
    for doc in 1..=27 {
        let run: Uuid = sqlx::query_scalar(
            "insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages)
             values ($1, 'manual_review', 'test', 'succeeded', '[]') returning id",
        )
        .bind(doc)
        .fetch_one(&pool)
        .await
        .unwrap();
        let mut baseline = json!({"content":empty,"archive_identity":archive});
        if doc == 2 {
            baseline["archive_identity"] = json!("other");
        }
        if doc == 4 {
            baseline["content"] = json!("unknown-prior-text");
        }
        let status = match doc {
            4 | 8 => "rejected",
            9 => "pending",
            _ => "applied",
        };
        let review: Uuid = sqlx::query_scalar(
            r#"insert into review_items (run_id, paperless_document_id, stage, status,
                suggested_patch, edited_patch, baseline, validation_warnings)
               values ($1, $2, 'ocr', $3, '{"content":"draft"}', '{"content":"corrected"}', $4, '[]')
               returning id"#
        ).bind(run).bind(doc).bind(status).bind(&baseline).fetch_one(&pool).await.unwrap();
        sqlx::query(
            "insert into document_inventory (paperless_document_id, ocr_body, ocr_content_hash, last_run_id)
             values ($1, $2, $3, $4)"
        ).bind(doc).bind(if doc == 3 {"newer"} else {"draft"})
            .bind(&draft_hash).bind((doc != 5).then_some(run)).execute(&pool).await.unwrap();
        if status == "applied" && doc != 6 {
            let identity = if doc == 7 { "other" } else { &archive };
            sqlx::query(
                r#"insert into paperless_apply_intents (source, source_key, owner_type, owner_id,
                    paperless_document_id, run_id, review_id, patch_hash, patch, response_state, metadata, state, confirmed_at)
                   values ('human_review', $1, 'user', 'test', $2, $3, $4, 'hash', '{"content":"corrected"}',
                    '{"content":"accepted"}', $5, 'finalized', now())"#
            ).bind(review.to_string()).bind(doc).bind(run).bind(review)
                .bind(json!({"archive_identity":identity,"stage":"ocr"})).execute(&pool).await.unwrap();
        }
    }
    let repaired = archivist_db::repair_review_ocr_index(&pool, &archive)
        .await
        .unwrap();
    assert_eq!((repaired.corrected, repaired.removed), (19, 2));
    let rows: Vec<(i32, Option<String>, Option<String>)> = sqlx::query_as(
        "select paperless_document_id, ocr_body, ocr_content_hash from document_inventory order by 1"
    ).fetch_all(&pool).await.unwrap();
    for (doc, body, hash) in rows {
        let expected = match doc {
            3 => Some("newer"),
            2..=7 => Some("draft"),
            8 | 9 => None,
            _ => Some("accepted"),
        };
        assert_eq!(body.as_deref(), expected, "document {doc}");
        if doc != 3 {
            assert_eq!(
                hash,
                expected.map(|s| hex::encode(Sha256::digest(s.as_bytes())))
            );
        }
    }
    let repeated = archivist_db::repair_review_ocr_index(&pool, &archive)
        .await
        .unwrap();
    assert_eq!((repeated.corrected, repeated.removed), (0, 0));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn apply_intent_is_stable_and_transitions_are_idempotent() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "approved").await;
    let input = intent_input(review_id);

    let first = prepare_apply_intent(&pool, &input).await.expect("prepare");
    let repeated = prepare_apply_intent(&pool, &input)
        .await
        .expect("repeat prepare");
    assert_eq!(first.attempt_id, repeated.attempt_id);
    assert_eq!(first.state, "prepared");
    assert_eq!(first.owner_id, "operator-1");

    assert!(
        mark_apply_intent_in_flight(&pool, first.attempt_id, "operator-1")
            .await
            .expect("start")
    );
    assert!(
        !mark_apply_intent_in_flight(&pool, first.attempt_id, "operator-1")
            .await
            .expect("repeat start")
    );
    assert!(
        mark_apply_intent_confirmed(
            &pool,
            first.attempt_id,
            "operator-1",
            Some(json!({"title": "x"})),
            12,
        )
        .await
        .expect("confirm")
    );
    assert!(
        !mark_apply_intent_confirmed(
            &pool,
            first.attempt_id,
            "operator-1",
            Some(json!({"title": "x"})),
            12,
        )
        .await
        .expect("repeat confirm")
    );

    let stored = get_apply_intent(&pool, first.attempt_id)
        .await
        .expect("get")
        .expect("intent exists");
    assert_eq!(stored.state, "confirmed");

    let success_counter: i64 =
        sqlx::query_scalar("select value from metrics_counters where name = 'apply_success_total'")
            .fetch_one(&pool)
            .await
            .expect("success counter");
    assert_eq!(success_counter, 1);
    let intent_audits: i64 = sqlx::query_scalar(
        "select count(*) from audit_events where event_type = 'document.patch_intent'",
    )
    .fetch_one(&pool)
    .await
    .expect("intent audit count");
    let confirmed_audits: i64 = sqlx::query_scalar(
        "select count(*) from audit_events where event_type = 'document.patch_confirmed'",
    )
    .fetch_one(&pool)
    .await
    .expect("confirmed audit count");
    assert_eq!((intent_audits, confirmed_audits), (1, 1));

    assert!(
        finalize_apply_intent(&pool, first.attempt_id)
            .await
            .expect("finalize")
    );
    assert!(
        !finalize_apply_intent(&pool, first.attempt_id)
            .await
            .expect("repeat finalize")
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn stale_review_recovery_never_requeues_an_active_intent() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "approved").await;
    claim_review_for_apply(&pool, review_id)
        .await
        .expect("claim");
    sqlx::query(
        "update review_items set reviewed_at = now() - interval '10 minutes' where id = $1",
    )
    .bind(review_id)
    .execute(&pool)
    .await
    .expect("backdate");
    let intent = prepare_apply_intent(&pool, &intent_input(review_id))
        .await
        .expect("prepare");

    assert_eq!(
        reset_stale_applying_reviews(&pool, 300)
            .await
            .expect("protected sweep"),
        0
    );
    let status: String = sqlx::query_scalar("select status from review_items where id = $1")
        .bind(review_id)
        .fetch_one(&pool)
        .await
        .expect("status");
    assert_eq!(status, "applying");

    assert!(
        fail_apply_intent(&pool, intent.attempt_id, "operator-1", "definite failure")
            .await
            .expect("fail intent")
    );
    assert_eq!(
        reset_stale_applying_reviews(&pool, 300)
            .await
            .expect("terminal sweep"),
        1
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn review_recovery_selects_only_the_newest_fallback_intent() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let review_id = seed_review(&pool, "approved").await;
    claim_review_for_apply(&pool, review_id)
        .await
        .expect("claim review");
    let first = prepare_apply_intent(&pool, &intent_input(review_id))
        .await
        .expect("prepare first intent");
    fail_apply_intent(
        &pool,
        first.attempt_id,
        "operator-1",
        "custom field rejected",
    )
    .await
    .expect("fail first intent");

    let mut fallback = intent_input(review_id);
    fallback.patch_hash = "sha256:fallback".to_owned();
    fallback.patch = json!({"title": "x"});
    let second = prepare_apply_intent(&pool, &fallback)
        .await
        .expect("prepare fallback intent");

    let recoverable = list_recoverable_review_apply_intents(&pool, 10)
        .await
        .expect("list recoverable");
    assert_eq!(recoverable.len(), 1);
    assert_eq!(recoverable[0].attempt_id, second.attempt_id);
}
