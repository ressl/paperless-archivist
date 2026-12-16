//! DB-required integration tests for the sync no-op guards (#302) and the
//! sessions.last_seen_at throttle (#316): an upsert whose payload matches the
//! stored row must not physically rewrite the tuple, the inventory status
//! ratchet must still fire on drift, and find_session must only refresh the
//! activity timestamp once per minute.
//!
//! Run locally with `DATABASE_URL=postgres://... cargo test -p archivist-db -- --ignored`.

use archivist_core::{
    PaperlessCustomField, PaperlessDocumentSummary, PaperlessNamedEntity, PaperlessTag, Role,
    Timestamp,
};
use archivist_db::{
    CatalogScan, DbPool, InventoryUpsert, connect, create_session, create_user_with_roles,
    find_session, migrate, ordered_inventory_documents, paperless_sync_cursor,
    publish_trigger_scan, trigger_cursor, update_paperless_sync_cursor, upsert_inventory_batch,
    upsert_inventory_item, upsert_paperless_custom_field, upsert_paperless_named_entity,
    upsert_paperless_tag,
};
use sqlx::{Executor, Row};
use time::Duration;
use tokio::sync::{Mutex, MutexGuard};

/// The tests in this binary truncate shared tables and then assert on their
/// global contents; run in parallel they race each other's truncate. Serialize
/// them on a shared lock (held for the whole test via the returned guard).
static DB_TABLE_LOCK: Mutex<()> = Mutex::const_new(());

async fn fresh_pool() -> Option<(MutexGuard<'static, ()>, DbPool)> {
    let guard = DB_TABLE_LOCK.lock().await;
    let url = std::env::var("DATABASE_URL").ok()?;
    let pool = connect(&url, 10).await.expect("connect test database (DB integration tests share one database: run them serially with `-- --ignored --test-threads=1`, see scripts/verify/migration_smoke.sh)");
    migrate(&pool).await.expect("apply migrations");
    pool.execute(r#"truncate users restart identity cascade;"#)
        .await
        .expect("truncate users");
    pool.execute(
        r#"truncate document_inventory, paperless_tags, paperless_correspondents,
                    paperless_document_types, paperless_custom_fields restart identity cascade;"#,
    )
    .await
    .expect("truncate sync tables");
    Some((guard, pool))
}

/// The row version (`xmin`) plus `last_seen_at`: a no-op upsert must leave
/// both untouched, a real change must move both.
async fn row_version(pool: &DbPool, table: &str, id_column: &str, id: i32) -> (String, Timestamp) {
    let sql =
        format!("select xmin::text as version, last_seen_at from {table} where {id_column} = $1");
    // SAFETY: table/id_column come from string literals in this test file.
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_one(pool)
        .await
        .expect("fetch row version");
    (
        row.try_get("version").expect("xmin"),
        row.try_get("last_seen_at").expect("last_seen_at"),
    )
}

fn inventory_item() -> InventoryUpsert {
    InventoryUpsert {
        paperless_document_id: 42,
        title: Some("Quarterly invoice".to_owned()),
        original_file_name: Some("invoice.pdf".to_owned()),
        current_tags: vec!["inbox".to_owned(), "invoice".to_owned()],
        current_tag_ids: vec![1, 2],
        correspondent_id: Some(7),
        document_type_id: Some(3),
        document_date: archivist_core::calendar_date(2026, 6, 1),
        paperless_modified_at: None,
        has_ocr_completion_tag: false,
        has_tagging_completion_tag: false,
        has_full_completion_tag: false,
    }
}

async fn apply_tag(pool: &DbPool, color: Option<&str>) {
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_tag(&mut tx, 1, "inbox", Some("inbox"), color, false)
        .await
        .expect("upsert tag");
    tx.commit().await.expect("commit");
}

async fn apply_inventory(pool: &DbPool, item: &InventoryUpsert) {
    let mut tx = pool.begin().await.expect("begin");
    upsert_inventory_item(&mut tx, item)
        .await
        .expect("upsert inventory item");
    tx.commit().await.expect("commit");
}

fn catalog_tag(id: i32, name: &str) -> PaperlessTag {
    PaperlessTag {
        id,
        name: name.into(),
        color: None,
        slug: None,
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn each_consumer_rechecks_renamed_tags_even_after_the_other_has_refreshed()
-> anyhow::Result<()> {
    let (_guard, pool) = fresh_pool().await.expect("disposable database");
    let mut settings = archivist_db::get_runtime_settings(&pool).await?;
    let key = uuid::Uuid::now_v7().to_string();
    settings.paperless.active_archive = key.clone();
    settings.paperless.base_url = "https://test.invalid/archive".into();
    let start = Timestamp::now();
    let original = [catalog_tag(4, "Inbox"), catalog_tag(9, "Paid")];
    let renamed = [catalog_tag(4, "File"), catalog_tag(9, "Paid")];
    // A pre-upgrade cursor has no record of what tags meant.
    sqlx::query(
        "insert into paperless_sync_state (archive_name, last_delta_cursor) values ($1, $2)",
    )
    .bind(&key)
    .bind(start)
    .execute(&pool)
    .await?;
    let api = paperless_sync_cursor(&pool, &settings, &original).await?;
    assert!(api.since.is_none());
    let mut tx = pool.begin().await?;
    update_paperless_sync_cursor(&mut tx, &key, "full_initial", start, &api).await?;
    tx.commit().await?;
    let worker = trigger_cursor(&pool, &key, &settings, &original).await?;
    assert!(worker.since.is_none());
    publish_trigger_scan(&pool, &key, start, &[], &worker).await?;
    let reordered = [
        catalog_tag(9, "Paid"),
        catalog_tag(4, "Inbox"),
        catalog_tag(10, "New"),
    ];
    assert!(
        paperless_sync_cursor(&pool, &settings, &reordered)
            .await?
            .since
            .is_some()
    );
    assert!(
        trigger_cursor(&pool, &key, &settings, &reordered)
            .await?
            .since
            .is_some()
    );
    assert!(
        paperless_sync_cursor(&pool, &settings, &original[..1])
            .await?
            .since
            .is_none()
    );
    let changed = paperless_sync_cursor(&pool, &settings, &renamed).await?;
    assert!(changed.since.is_none());
    let mut tx = pool.begin().await?;
    update_paperless_sync_cursor(
        &mut tx,
        &key,
        "full_initial",
        start + Duration::minutes(1),
        &changed,
    )
    .await?;
    tx.commit().await?;
    assert!(
        paperless_sync_cursor(&pool, &settings, &renamed)
            .await?
            .since
            .is_some()
    );
    assert!(
        trigger_cursor(&pool, &key, &settings, &renamed)
            .await?
            .since
            .is_none()
    );
    settings.workflow.tags.trigger_process = "File".into();
    assert!(
        paperless_sync_cursor(&pool, &settings, &renamed)
            .await?
            .since
            .is_none()
    );
    assert!(
        trigger_cursor(&pool, &key, &settings, &original)
            .await?
            .since
            .is_none()
    );
    settings.workflow.tags.trigger_process = "ai-process".into();
    settings.paperless.base_url = "https://test.invalid/another".into();
    assert!(
        paperless_sync_cursor(&pool, &settings, &renamed)
            .await?
            .since
            .is_none()
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn a_late_catalog_entry_repairs_an_unresolved_id_after_empty_deltas() -> anyhow::Result<()> {
    let (_guard, pool) = fresh_pool().await.expect("disposable database");
    let settings = archivist_db::get_runtime_settings(&pool).await?;
    let key = uuid::Uuid::now_v7().to_string();
    let start = Timestamp::now();
    let tags = [catalog_tag(1, "old")];
    let mut worker = trigger_cursor(&pool, &key, &settings, &tags).await?;
    let document = serde_json::from_value(serde_json::json!({"id": 42, "tags": [1, 300]}))?;
    worker.observe_documents(&[document]);
    publish_trigger_scan(&pool, &key, start, &[], &worker).await?;
    let next = trigger_cursor(&pool, &key, &settings, &tags).await?;
    assert!(next.since.is_some());
    publish_trigger_scan(&pool, &key, start + Duration::minutes(1), &[], &next).await?;
    let recovered = [catalog_tag(1, "old"), catalog_tag(300, "ai-ocr")];
    assert!(
        trigger_cursor(&pool, &key, &settings, &recovered)
            .await?
            .since
            .is_none()
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn bulk_inventory_preserves_duplicate_order_and_per_document_status() -> anyhow::Result<()> {
    let (_guard, pool) = fresh_pool().await.expect("disposable database");
    let tags = archivist_db::get_runtime_settings(&pool)
        .await?
        .workflow
        .tags;
    let literal = r#"Müller, "A" {2} \ Archiv"#;
    let names = [
        (1, tags.completion_processed.as_str()),
        (2, tags.completion_metadata.as_str()),
        (3, literal),
    ]
    .into_iter()
    .collect();
    let document = |id, title: &str, ids| PaperlessDocumentSummary {
        id,
        title: Some(title.into()),
        created: Some("2024-02-29".into()),
        modified: Some("2026-05-03T08:24:21.123456+01:00".into()),
        content: None,
        tags: ids,
        correspondent: None,
        document_type: Some(3),
        original_file_name: None,
    };
    apply_inventory(&pool, &inventory_item()).await;
    pool.execute("update document_inventory set ocr_status='rejected', metadata_status='skipped'")
        .await?;
    let mut old = document(42, "stale", vec![]);
    old.modified = Some("2026-05-03T07:24:21.123455Z".into());
    let mut docs = vec![
        document(43, "other", vec![1]),
        document(42, "first", vec![2]),
        document(42, "latest", vec![1, 3]),
        old,
        document(41, "empty", vec![]),
    ];
    let size = i32::try_from(archivist_db::INVENTORY_SYNC_BATCH_SIZE)?;
    docs.extend((1..=size).rev().map(|i| document(100 + i, "tail", vec![])));
    let ordered = ordered_inventory_documents(&docs);
    let mut tx = pool.begin().await?;
    upsert_inventory_batch(&mut tx, &[], &names, &tags).await?;
    upsert_inventory_batch(&mut tx, &ordered, &names, &tags).await?;
    tx.commit().await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("select count(*) from document_inventory")
            .fetch_one(&pool)
            .await?,
        i64::from(size) + 3
    );
    let result = sqlx::query(
        "select title, current_tags, ocr_status, metadata_status, complete,
                document_date::text as date, correspondent_id, document_type_id
         from document_inventory where paperless_document_id = 42",
    )
    .fetch_one(&pool)
    .await?;
    assert_eq!(result.get::<String, _>("title"), "latest");
    assert_eq!(
        result.get::<Vec<String>, _>("current_tags"),
        [tags.completion_processed.as_str(), literal]
    );
    assert_eq!(result.get::<String, _>("ocr_status"), "rejected");
    assert_eq!(result.get::<String, _>("metadata_status"), "succeeded");
    assert!(result.get::<bool, _>("complete"));
    assert_eq!(result.get::<String, _>("date"), "2024-02-29");
    assert_eq!(result.get::<Option<i32>, _>("correspondent_id"), None);
    assert_eq!(result.get::<i32, _>("document_type_id"), 3);
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "select ocr_status from document_inventory where paperless_document_id in (41, 43)
         order by paperless_document_id"
        )
        .fetch_all(&pool)
        .await?,
        ["unknown", "succeeded"]
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn catalog_refresh_retires_deleted_ids_and_distinguishes_unavailable_from_empty()
-> anyhow::Result<()> {
    let (_guard, pool) = fresh_pool().await.expect("disposable database");
    let settings = archivist_db::get_runtime_settings(&pool).await?;
    let tags = [PaperlessTag {
        id: 1,
        name: settings.workflow.tags.trigger_process.to_uppercase(),
        color: None,
        slug: None,
    }];
    let names = [
        PaperlessNamedEntity {
            id: 3,
            name: "First".into(),
        },
        PaperlessNamedEntity {
            id: 4,
            name: "Second".into(),
        },
    ];
    let fields = [PaperlessCustomField {
        id: 8,
        name: "Amount".into(),
        data_type: Some("monetary".into()),
    }];
    let mut previous = None;
    for _ in 0..2 {
        let scan = CatalogScan::begin(&pool, &settings).await?;
        let mut tx = pool.begin().await?;
        assert!(
            scan.publish(&mut tx, &tags, &names, &names, Some(&fields))
                .await?
        );
        tx.commit().await?;
        let versions = [
            row_version(&pool, "paperless_tags", "id", 1).await,
            row_version(&pool, "paperless_correspondents", "id", 3).await,
            row_version(&pool, "paperless_document_types", "id", 4).await,
            row_version(&pool, "paperless_custom_fields", "id", 8).await,
        ];
        if let Some(old) = previous {
            assert_eq!(old, versions);
        }
        previous = Some(versions);
    }
    assert!(
        sqlx::query_scalar::<_, bool>("select is_workflow from paperless_tags where id = 1")
            .fetch_one(&pool)
            .await?
    );
    let scan = CatalogScan::begin(&pool, &settings).await?;
    let mut tx = pool.begin().await?;
    let changed = [PaperlessNamedEntity {
        id: 3,
        name: "Renamed".into(),
    }];
    assert!(
        scan.publish(&mut tx, &[], &changed, &names[1..], None)
            .await?
    );
    tx.commit().await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("select count(*) from paperless_tags")
            .fetch_one(&pool)
            .await?,
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("select name from paperless_correspondents")
            .fetch_all(&pool)
            .await?,
        ["Renamed"]
    );
    assert_eq!(
        sqlx::query_scalar::<_, i32>("select id from paperless_document_types")
            .fetch_all(&pool)
            .await?,
        [4]
    );
    assert_eq!(archivist_db::list_custom_fields(&pool).await?[0].id, 8);
    let empty = CatalogScan::begin(&pool, &settings).await?;
    let mut tx = pool.begin().await?;
    assert!(empty.publish(&mut tx, &[], &[], &[], Some(&[])).await?);
    tx.commit().await?;
    assert!(archivist_db::list_custom_fields(&pool).await?.is_empty());
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn catalog_refresh_fences_old_responses_and_rolls_back_publication() -> anyhow::Result<()> {
    let (_guard, pool) = fresh_pool().await.expect("disposable database");
    let settings = archivist_db::get_runtime_settings(&pool).await?;
    let first = CatalogScan::begin(&pool, &settings).await?;
    let second = CatalogScan::begin(&pool, &settings).await?;
    let aborted = CatalogScan::begin(&pool, &settings).await?;
    let stale = [PaperlessNamedEntity {
        id: 2,
        name: "Old".into(),
    }];
    let mut tx = pool.begin().await?;
    assert!(aborted.publish(&mut tx, &[], &stale, &[], None).await?);
    tx.rollback().await?;
    let mut tx = pool.begin().await?;
    assert!(second.publish(&mut tx, &[], &[], &[], None).await?);
    tx.commit().await?;
    let mut tx = pool.begin().await?;
    assert!(!first.publish(&mut tx, &[], &stale, &[], None).await?);
    assert!(!first.current_for_batch(&mut tx).await?);
    assert!(second.current_for_batch(&mut tx).await?);
    tx.commit().await?;
    assert!(
        archivist_db::list_paperless_correspondent_options(&pool, 10)
            .await?
            .is_empty()
    );
    let mut other_settings = settings;
    other_settings.revision = Some(uuid::Uuid::now_v7());
    let obsolete = CatalogScan::begin(&pool, &other_settings).await?;
    let mut tx = pool.begin().await?;
    assert!(!obsolete.publish(&mut tx, &[], &stale, &[], None).await?);
    tx.rollback().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn sync_upserts_skip_physical_writes_when_payload_unchanged() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    // Tags: identical payload leaves the tuple (and last_seen_at) untouched.
    apply_tag(&pool, Some("#ff0000")).await;
    let before = row_version(&pool, "paperless_tags", "id", 1).await;
    apply_tag(&pool, Some("#ff0000")).await;
    assert_eq!(
        row_version(&pool, "paperless_tags", "id", 1).await,
        before,
        "identical tag upsert must be a no-op"
    );
    apply_tag(&pool, Some("#00ff00")).await;
    let after = row_version(&pool, "paperless_tags", "id", 1).await;
    assert_ne!(after.0, before.0, "changed tag must rewrite the row");
    assert!(after.1 > before.1, "changed tag must bump last_seen_at");

    // Named entities (correspondents/document types share the statement).
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_named_entity(&mut tx, "paperless_correspondents", 5, "ACME")
        .await
        .expect("upsert correspondent");
    tx.commit().await.expect("commit");
    let before = row_version(&pool, "paperless_correspondents", "id", 5).await;
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_named_entity(&mut tx, "paperless_correspondents", 5, "ACME")
        .await
        .expect("re-upsert correspondent");
    tx.commit().await.expect("commit");
    assert_eq!(
        row_version(&pool, "paperless_correspondents", "id", 5).await,
        before,
        "identical correspondent upsert must be a no-op"
    );
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_named_entity(&mut tx, "paperless_correspondents", 5, "ACME Corp")
        .await
        .expect("rename correspondent");
    tx.commit().await.expect("commit");
    let after = row_version(&pool, "paperless_correspondents", "id", 5).await;
    assert_ne!(after.0, before.0, "renamed correspondent must rewrite");

    // Custom fields: NULL data_type must compare as equal, not as a change.
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_custom_field(&mut tx, 9, "Amount", None)
        .await
        .expect("upsert custom field");
    tx.commit().await.expect("commit");
    let before = row_version(&pool, "paperless_custom_fields", "id", 9).await;
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_custom_field(&mut tx, 9, "Amount", None)
        .await
        .expect("re-upsert custom field");
    tx.commit().await.expect("commit");
    assert_eq!(
        row_version(&pool, "paperless_custom_fields", "id", 9).await,
        before,
        "identical custom field upsert must be a no-op"
    );
    let mut tx = pool.begin().await.expect("begin");
    upsert_paperless_custom_field(&mut tx, 9, "Amount", Some("monetary"))
        .await
        .expect("change custom field");
    tx.commit().await.expect("commit");
    assert_ne!(
        row_version(&pool, "paperless_custom_fields", "id", 9)
            .await
            .0,
        before.0,
        "changed data_type must rewrite"
    );

    // Inventory: identical document payload is a no-op, a title change writes.
    let item = inventory_item();
    apply_inventory(&pool, &item).await;
    let before = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;
    apply_inventory(&pool, &item).await;
    assert_eq!(
        row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
        before,
        "identical inventory upsert must be a no-op"
    );
    let mut renamed = inventory_item();
    renamed.title = Some("Quarterly invoice (signed)".to_owned());
    apply_inventory(&pool, &renamed).await;
    let after = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;
    assert_ne!(after.0, before.0, "changed inventory row must rewrite");
    assert!(
        after.1 > before.1,
        "changed inventory row must bump last_seen_at"
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn inventory_upsert_guard_preserves_status_ratchet_semantics() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    let item = inventory_item();
    apply_inventory(&pool, &item).await;

    // Another writer moved ocr_status (e.g. the failed-retry path). With the
    // completion tag still absent the upsert keeps it — and must stay a no-op.
    pool.execute(
        r#"update document_inventory set ocr_status = 'queued' where paperless_document_id = 42"#,
    )
    .await
    .expect("simulate retry writer");
    let before = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;
    apply_inventory(&pool, &item).await;
    assert_eq!(
        row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
        before,
        "without the completion tag the upsert must not touch ocr_status"
    );

    // The completion tag appears: the guard must let the ratchet through.
    let mut tagged = inventory_item();
    tagged.has_ocr_completion_tag = true;
    tagged.current_tags.push("ocr-done".to_owned());
    tagged.current_tag_ids.push(11);
    apply_inventory(&pool, &tagged).await;
    let row = sqlx::query(
        r#"select ocr_status from document_inventory where paperless_document_id = 42"#,
    )
    .fetch_one(&pool)
    .await
    .expect("fetch ocr_status");
    assert_eq!(
        row.try_get::<String, _>("ocr_status").expect("ocr_status"),
        "succeeded"
    );

    // Drift: ocr_status downgraded while the completion tag stays set. The
    // payload is now identical to the stored flags, but the computed ratchet
    // differs — the guard must fire and restore 'succeeded' (pre-#302
    // behavior, just without the unconditional rewrite on every round).
    pool.execute(
        r#"update document_inventory set ocr_status = 'failed' where paperless_document_id = 42"#,
    )
    .await
    .expect("simulate status drift");
    apply_inventory(&pool, &tagged).await;
    let row = sqlx::query(
        r#"select ocr_status from document_inventory where paperless_document_id = 42"#,
    )
    .fetch_one(&pool)
    .await
    .expect("fetch ocr_status");
    assert_eq!(
        row.try_get::<String, _>("ocr_status").expect("ocr_status"),
        "succeeded",
        "the ratchet must re-fire on drifted ocr_status"
    );

    // complete is an overwrite, not a ratchet: a stage marked the document
    // complete, but Paperless does not carry the processed tag — the sync
    // must still win and flip it back, exactly like the unguarded version.
    pool.execute(
        r#"update document_inventory set complete = true where paperless_document_id = 42"#,
    )
    .await
    .expect("simulate stage completion");
    apply_inventory(&pool, &tagged).await;
    let row =
        sqlx::query(r#"select complete from document_inventory where paperless_document_id = 42"#)
            .fetch_one(&pool)
            .await
            .expect("fetch complete");
    assert!(
        !row.try_get::<bool, _>("complete").expect("complete"),
        "sync without the processed tag must overwrite complete back to false"
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn sync_keeps_stage_decisions_when_processed_markers_arrive() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    for (ocr, metadata) in [
        ("rejected", "waiting_review"),
        ("waiting_review", "rejected"),
        ("skipped", "not_needed"),
    ] {
        let mut item = inventory_item();
        apply_inventory(&pool, &item).await;
        sqlx::query(
            "update document_inventory set ocr_status = $1, metadata_status = $2
             where paperless_document_id = 42",
        )
        .bind(ocr)
        .bind(metadata)
        .execute(&pool)
        .await
        .unwrap();
        item.has_full_completion_tag = true;
        // A previous success marker can still exist during a manual rerun
        // waiting for approval. The other stage has only the global tag.
        item.has_tagging_completion_tag = metadata == "waiting_review";
        item.has_ocr_completion_tag = ocr == "waiting_review";
        apply_inventory(&pool, &item).await;
        let statuses: (String, String, bool) = sqlx::query_as(
            "select ocr_status, metadata_status, complete from document_inventory
             where paperless_document_id = 42",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(statuses, (ocr.to_owned(), metadata.to_owned(), true));
        let before = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;
        apply_inventory(&pool, &item).await;
        assert_eq!(
            row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
            before
        );
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn inventory_upsert_ratchets_metadata_and_full_completion_tags() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    let item = inventory_item();
    apply_inventory(&pool, &item).await;

    pool.execute(
        r#"update document_inventory
              set ocr_status = 'failed', metadata_status = 'rejected'
            where paperless_document_id = 42"#,
    )
    .await
    .expect("seed drifted stage statuses");

    let mut metadata_tagged = inventory_item();
    metadata_tagged.has_tagging_completion_tag = true;
    metadata_tagged
        .current_tags
        .push("metadata-done".to_owned());
    metadata_tagged.current_tag_ids.push(12);
    apply_inventory(&pool, &metadata_tagged).await;

    let row = sqlx::query(
        r#"select ocr_status, metadata_status, complete
             from document_inventory
            where paperless_document_id = 42"#,
    )
    .fetch_one(&pool)
    .await
    .expect("fetch metadata-tagged inventory");
    assert_eq!(
        row.try_get::<String, _>("ocr_status").expect("ocr_status"),
        "failed",
        "a metadata-only completion tag must not overwrite OCR history"
    );
    assert_eq!(
        row.try_get::<String, _>("metadata_status")
            .expect("metadata_status"),
        "succeeded",
        "the metadata completion tag must ratchet metadata to succeeded"
    );
    assert!(!row.try_get::<bool, _>("complete").expect("complete"));

    let mut fully_tagged = metadata_tagged;
    fully_tagged.has_full_completion_tag = true;
    fully_tagged.current_tags.push("ai-processed".to_owned());
    fully_tagged.current_tag_ids.push(13);
    apply_inventory(&pool, &fully_tagged).await;

    let row = sqlx::query(
        r#"select ocr_status, metadata_status, complete
             from document_inventory
            where paperless_document_id = 42"#,
    )
    .fetch_one(&pool)
    .await
    .expect("fetch fully tagged inventory");
    assert_eq!(
        row.try_get::<String, _>("ocr_status").expect("ocr_status"),
        "succeeded",
        "the full completion tag must ratchet OCR to succeeded"
    );
    assert_eq!(
        row.try_get::<String, _>("metadata_status")
            .expect("metadata_status"),
        "succeeded",
        "the full completion tag must ratchet metadata to succeeded"
    );
    assert!(row.try_get::<bool, _>("complete").expect("complete"));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn inventory_upsert_does_not_erase_known_modified_timestamp() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    let known_modified = "2026-07-18T08:12:34.567890+00:00"
        .parse::<Timestamp>()
        .expect("valid timestamp");
    let mut complete_item = inventory_item();
    complete_item.paperless_modified_at = Some(known_modified);
    apply_inventory(&pool, &complete_item).await;
    let before = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;

    let mut stale = inventory_item();
    stale.paperless_modified_at = Some(known_modified - time::Duration::minutes(10));
    stale.current_tags = vec!["outdated".to_owned()];
    apply_inventory(&pool, &stale).await;
    assert_eq!(
        row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
        before
    );
    let partial_item = inventory_item();
    apply_inventory(&pool, &partial_item).await;

    assert_eq!(
        row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
        before,
        "a sync without a modified timestamp must be a physical no-op"
    );
    let stored: Option<Timestamp> = sqlx::query_scalar(
        "select paperless_modified_at from document_inventory where paperless_document_id = 42",
    )
    .fetch_one(&pool)
    .await
    .expect("fetch modified timestamp");
    assert_eq!(stored, Some(known_modified));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn confirmed_writes_defer_incomplete_stale_or_unrelated_snapshots_to_sync() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };
    let mut settings = archivist_core::RuntimeSettings::default();
    settings.paperless.base_url = "https://archive.example.test".into();
    let archive = settings.paperless.archive_identity().unwrap();
    sqlx::query(
        "insert into settings (key, value) values ('runtime', $1)
         on conflict (key) do update set value = excluded.value",
    )
    .bind(serde_json::json!(settings))
    .execute(&pool)
    .await
    .unwrap();
    let mut item = inventory_item();
    item.paperless_modified_at = Some("2026-07-15T13:00:00Z".parse().unwrap());
    apply_inventory(&pool, &item).await;
    apply_tag(&pool, None).await;
    let before = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;
    let mut conn = pool.acquire().await.unwrap();
    let fresh = Some("2026-07-15T13:01:00Z");
    for (identity, modified, tags) in [
        ("another archive", fresh, vec![1]),
        (&archive, Some("2026-07-15T12:00:00Z"), vec![1]),
        (&archive, None, vec![1]),
        (&archive, Some("unknown"), vec![1]),
        (&archive, fresh, vec![1, 101]),
    ] {
        let document = serde_json::from_value(serde_json::json!({
            "id": 42, "title": "must not overwrite", "modified": modified, "tags": tags
        }))
        .unwrap();
        archivist_db::refresh_applied_document(&mut conn, identity, &document)
            .await
            .unwrap();
        assert_eq!(
            row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
            before
        );
    }
    let document = serde_json::from_value(serde_json::json!({
        "id": 42, "title": "new", "modified": fresh, "tags": [1]
    }))
    .unwrap();
    archivist_db::refresh_applied_document(&mut conn, &archive, &document)
        .await
        .unwrap();
    let after = row_version(&pool, "document_inventory", "paperless_document_id", 42).await;
    assert_ne!(before, after);
    archivist_db::refresh_applied_document(&mut conn, &archive, &document)
        .await
        .unwrap();
    assert_eq!(
        row_version(&pool, "document_inventory", "paperless_document_id", 42).await,
        after
    );
    pool.execute("delete from settings where key = 'runtime'")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn find_session_throttles_last_seen_at_updates() {
    let Some((_db_lock, pool)) = fresh_pool().await else {
        return;
    };

    let user_id = create_user_with_roles(
        &pool,
        "session-user",
        None,
        "local-password-hash",
        &[Role::Viewer],
        None,
    )
    .await
    .expect("create user");
    let session_id = create_session(
        &pool,
        user_id,
        "throttle-session-hash",
        "csrf-secret-hash",
        Timestamp::now() + Duration::hours(1),
    )
    .await
    .expect("create session");

    async fn last_seen(pool: &DbPool, session_id: uuid::Uuid) -> Option<Timestamp> {
        sqlx::query(r#"select last_seen_at from sessions where id = $1"#)
            .bind(session_id)
            .fetch_one(pool)
            .await
            .expect("fetch session")
            .try_get("last_seen_at")
            .expect("last_seen_at")
    }

    // First authenticated request: NULL → now().
    let principal = find_session(&pool, "throttle-session-hash")
        .await
        .expect("find session")
        .expect("session resolves");
    assert_eq!(principal.user_id, user_id);
    let first = last_seen(&pool, session_id)
        .await
        .expect("first lookup sets last_seen_at");

    // Immediate follow-up requests are throttled: no write, same timestamp.
    find_session(&pool, "throttle-session-hash")
        .await
        .expect("find session again")
        .expect("session still resolves");
    assert_eq!(
        last_seen(&pool, session_id).await,
        Some(first),
        "a lookup within 60s must not rewrite last_seen_at"
    );

    // Once the stored timestamp is older than the 60s window, it refreshes.
    pool.execute(
        r#"update sessions set last_seen_at = now() - interval '2 minutes' where session_hash = 'throttle-session-hash'"#,
    )
    .await
    .expect("backdate last_seen_at");
    let backdated = last_seen(&pool, session_id)
        .await
        .expect("backdated value present");
    find_session(&pool, "throttle-session-hash")
        .await
        .expect("find session after backdate")
        .expect("session resolves after backdate");
    let refreshed = last_seen(&pool, session_id)
        .await
        .expect("refreshed value present");
    assert!(
        refreshed > backdated,
        "a lookup after the 60s window must refresh last_seen_at"
    );
}
