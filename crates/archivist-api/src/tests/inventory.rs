//! #447: inventory filters, saved views and export tests.

use crate::test_support::*;
use crate::*;

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn metadata_trace_resolves_review_values_by_id_even_if_some_names_were_dropped() {
    let state = security_db_state().await.unwrap();
    let pool = state.pool.clone();
    let (_, session) = harness_user(&pool, "trace-values", &[Role::Admin]).await;
    sqlx::raw_sql(
        r#"
        delete from paperless_correspondents where id=78101;
        delete from paperless_document_types where id=78101;
        delete from paperless_tags where id in (78101,78103);
        delete from paperless_custom_fields where id in (78101,78102);
        insert into paperless_correspondents(id,name) values (78101,'Example Ltd');
        insert into paperless_document_types(id,name) values (78101,'Invoice');
        insert into paperless_tags(id,name) values (78101,'Incoming');
        insert into paperless_custom_fields(id,name) values (78101,'Amount'), (78102,'Paid');
        insert into pipeline_runs(id,paperless_document_id,mode,trigger_tag,status,stages)
        values ('59413087-9d67-4760-8a25-66046d315fe4',786,'manual_review','test','waiting_review','["metadata"]');
        insert into jobs(run_id,paperless_document_id,stage,status,payload)
        values ('59413087-9d67-4760-8a25-66046d315fe4',786,'metadata','waiting_review','{}');
        insert into review_items(run_id,paperless_document_id,stage,status,suggested_patch)
        values ('59413087-9d67-4760-8a25-66046d315fe4',786,'metadata','pending',
                 '{"correspondent":78101,"document_type":78101,"tags":[78101,78103],
                   "archivist_new_objects":{"tags":["New tag"]}}'),
               ('59413087-9d67-4760-8a25-66046d315fe4',786,'metadata','pending',
                 '{"custom_fields":[{"field":78102,"value":false},{"field":78101,"value":0}],
                   "standard_metadata":{"field":"fields","suggested_names":["Dropped","Paid","Amount"]}}');
        "#,
    ).execute(&pool).await.unwrap();
    let response = TestApi::new(state)
        .send(
            Method::GET,
            "/api/inventory/786/metadata-trace",
            &session,
            None,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK);
    let outcomes = &response.body["latest_run"]["per_field_outcomes"];
    assert_eq!(outcomes[1]["value"], "Example Ltd");
    assert_eq!(outcomes[2]["value"], "Invoice");
    assert_eq!(
        outcomes[4]["value"],
        json!(["Incoming", "#78103", "New tag"])
    );
    assert_eq!(outcomes[5]["value"][0]["name"], "Paid");
    assert_eq!(outcomes[5]["value"][0]["value"], false);
    assert_eq!(outcomes[5]["value"][1]["name"], "Amount");
    assert_eq!(outcomes[5]["value"][1]["value"], 0);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn inventory_next_step_matches_pipeline_rules_after_configuration_changes() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (user, admin) = harness_user(&pool, "inventory-next-stage", &[Role::Admin]).await;
    sqlx::query("delete from document_inventory")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        r#"insert into document_inventory (paperless_document_id, ocr_status, metadata_status,
                has_ocr_completion_tag, has_tagging_completion_tag, has_full_completion_tag, next_required_stage)
            values (921, 'unknown', 'unknown', false, false, false, null),
                   (922, 'unknown', 'failed', true, false, false, 'ocr'),
                   (923, 'rejected', 'skipped', false, false, false, 'metadata'),
                   (924, 'unknown', 'failed', false, false, true, null),
                   (925, 'unknown', 'unknown', false, true, false, null)"#,
    ).execute(&pool).await.unwrap();
    sqlx::query(
        r#"insert into review_items (paperless_document_id, stage, status, suggested_patch)
           select n, 'metadata', 'pending', '{}'::jsonb from generate_series(921, 926) n"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let api = TestApi::new(state);
    let mut settings = RuntimeSettings::default();
    settings.workflow.paused = false;
    settings.workflow.mode = ProcessingMode::AutoSelectReview;
    for (stages, expected) in [
        (
            vec![Stage::Ocr, Stage::Metadata],
            json!(["ocr", "metadata", null, null, "ocr"]),
        ),
        (
            vec![Stage::Metadata],
            json!(["metadata", "metadata", null, null, null]),
        ),
        (vec![Stage::Ocr], json!(["ocr", null, null, null, "ocr"])),
        (vec![], json!([null, null, null, null, null])),
    ] {
        settings.workflow.enabled_stages = stages;
        update_runtime_settings(&pool, &settings, user)
            .await
            .unwrap();
        let response = api
            .send(Method::GET, "/api/inventory?limit=10", &admin, None)
            .await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        let items = response.body["items"].as_array().unwrap();
        assert_eq!(items.len(), 5);
        let exported = api
            .send(
                Method::GET,
                "/api/inventory/export?format=json",
                &admin,
                None,
            )
            .await;
        assert_eq!(exported.status, StatusCode::OK, "{}", exported.body);
        let reviews = api
            .send(
                Method::GET,
                "/api/reviews?status=pending&limit=10",
                &admin,
                None,
            )
            .await;
        assert_eq!(reviews.status, StatusCode::OK, "{}", reviews.body);
        let proposals = reviews.body["items"].as_array().unwrap();
        assert_eq!(proposals.len(), 6);
        for proposal in proposals {
            let index = (proposal["paperless_document_id"].as_u64().unwrap() - 921) as usize;
            let next = &proposal["debug_context"]["next_required_stage"];
            assert_eq!(next, expected.get(index).unwrap_or(&Value::Null));
        }
        for (index, item) in items.iter().rev().enumerate() {
            assert_eq!(
                exported.body[4 - index]["next_required_stage"],
                expected[index]
            );
            assert_eq!(
                item["next_required_stage"], expected[index],
                "document {}",
                item["paperless_document_id"]
            );
            let debug = &item["debug_context"];
            assert_eq!(debug["next_required_stage"], expected[index]);
            assert_eq!(
                debug["selector_reason"] == "missing_enabled_stage",
                !expected[index].is_null()
            );
        }
        let matching = api
            .send(Method::GET, "/api/batches/preview", &admin, None)
            .await;
        assert_eq!(
            matching.body["counts"]["full"],
            expected
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| !item.is_null())
                .count()
        );
        assert_eq!(
            matching.body["revision"],
            response.body["workflow_revision"]
        );
    }
    sqlx::query("delete from settings where key='runtime'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("delete from document_inventory")
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn stale_queue_confirmation_cannot_switch_from_review_to_automatic_writes() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (user, admin) = harness_user(&pool, "queue-confirmation", &[Role::Admin]).await;
    let mut settings = RuntimeSettings::default();
    settings.workflow.mode = ProcessingMode::ManualReview;
    settings.workflow.enabled_stages = vec![Stage::Ocr];
    update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    sqlx::query("delete from document_inventory")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("insert into document_inventory (paperless_document_id, title, ocr_status, metadata_status) values (914, 'Beispiel', 'failed', 'failed')")
        .execute(&pool).await.unwrap();
    let api = TestApi::new(state);
    let before = api
        .send(Method::GET, "/api/dashboard/live", &admin, None)
        .await;
    let revision = before.body["workflow_revision"].as_str().unwrap();
    let preview = api
        .send(Method::GET, "/api/batches/preview", &admin, None)
        .await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.body);
    assert_eq!(preview.body["revision"], revision);
    assert_eq!(preview.body["enabled_stages"], json!(["ocr"]));
    assert_eq!(preview.body["mode"], "manual_review");
    assert_eq!(
        preview.body["counts"],
        json!({"missing_ocr":1,"full":1,"failed":1})
    );
    settings.workflow.mode = ProcessingMode::FullAuto;
    settings.workflow.dry_run = false;
    settings.workflow.enabled_stages = vec![Stage::Ocr, Stage::Metadata];
    update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    for (path, body) in [
        ("/api/batches/full", None),
        ("/api/batches/ocr", None),
        ("/api/batches/rerun-failed", None),
        (
            "/api/batches/rerun",
            Some(json!({"document_ids":[914],"stages":["ocr"]})),
        ),
        (
            "/api/documents/914/trigger",
            Some(json!({"stages":["ocr"]})),
        ),
    ] {
        let response = api
            .send(
                Method::POST,
                &format!("{path}?expected_revision={revision}"),
                &admin,
                body,
            )
            .await;
        assert_eq!(
            response.status,
            StatusCode::CONFLICT,
            "{path}: {}",
            response.body
        );
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("select count(*) from jobs")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    let current = api
        .send(Method::GET, "/api/inventory?limit=1", &admin, None)
        .await;
    let next = current.body["workflow_revision"].as_str().unwrap();
    assert_ne!(next, revision);
    let accepted = api
        .send(
            Method::POST,
            &format!("/api/batches/full?expected_revision={next}"),
            &admin,
            None,
        )
        .await;
    assert_eq!(accepted.status, StatusCode::OK, "{}", accepted.body);
    assert_eq!(accepted.body["queued"], 1);
    sqlx::query("delete from settings where key='runtime'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("delete from document_inventory")
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn inventory_actions_follow_the_displayed_steps_and_keep_explicit_ocr() {
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (user, admin) = harness_user(&pool, "inventory-steps", &[Role::Admin]).await;
    let mut settings = RuntimeSettings::default();
    settings.workflow.enabled_stages = vec![Stage::Ocr];
    archivist_db::update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    sqlx::query("delete from document_inventory")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        r#"insert into document_inventory
           (paperless_document_id, title, ocr_status, metadata_status, current_run_status)
           values (901, 'OCR', 'failed', 'succeeded', 'failed'),
                  (902, 'Metadata', 'succeeded', 'failed', 'failed'),
                  (903, 'In progress', 'failed', 'failed', 'running')"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let api = TestApi::new(state);
    for path in ["/api/inventory?limit=1", "/api/dashboard/live"] {
        let response = api.send(Method::GET, path, &admin, None).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        assert_eq!(response.body["enabled_stages"], json!(["ocr"]));
    }
    for (path, body) in [
        ("/api/documents/902/trigger", json!({"stages":["metadata"]})),
        (
            "/api/batches/rerun",
            json!({"document_ids":[901,902],"stages":["ocr","metadata"]}),
        ),
    ] {
        let response = api.send(Method::POST, path, &admin, Some(body)).await;
        assert_eq!(
            response.status,
            StatusCode::BAD_REQUEST,
            "{}",
            response.body
        );
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("select count(*) from jobs")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    let retry = api
        .send(Method::POST, "/api/batches/rerun-failed", &admin, None)
        .await;
    assert_eq!(retry.status, StatusCode::OK, "{}", retry.body);
    assert_eq!(
        retry.body,
        json!({"candidates":1, "queued":1, "created":1, "reused":0})
    );
    let jobs =
        sqlx::query_as::<_, (i32, String)>("select paperless_document_id, stage::text from jobs")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(jobs, vec![(901, "ocr".to_string())]);

    settings.workflow.enabled_stages.clear();
    archivist_db::update_runtime_settings(&pool, &settings, user)
        .await
        .unwrap();
    for path in ["/api/batches/full", "/api/batches/rerun-failed"] {
        let response = api.send(Method::POST, path, &admin, None).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        assert_eq!(response.body["queued"], 0);
    }
    let path = "/api/documents/902/trigger";
    let implied = api.send(Method::POST, path, &admin, Some(json!({}))).await;
    assert_eq!(implied.status, StatusCode::BAD_REQUEST, "{}", implied.body);
    let manual = api
        .send(Method::POST, path, &admin, Some(json!({"stages":["ocr"]})))
        .await;
    assert_eq!(manual.status, StatusCode::OK, "{}", manual.body);
    assert_eq!(manual.body["created"], true);
    sqlx::query("delete from settings where key='runtime'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("delete from document_inventory")
        .execute(&pool)
        .await
        .unwrap();
}

// ----- #447 inventory filters / views / export, #448 audit log --------

#[test]
fn inventory_id_filters_accept_ids_and_none_only() {
    let filter = parse_inventory_id_filter("correspondent", Some("7, none,7,12".to_owned()))
        .expect("valid filter");
    assert_eq!(filter.ids, vec![7, 12]);
    assert!(filter.include_none);
    assert!(
        parse_inventory_id_filter("correspondent", None)
            .unwrap()
            .is_empty()
    );
    for bad in ["abc", "0", "-3", "7;8"] {
        let error =
            parse_inventory_id_filter("document_type", Some(bad.to_owned())).expect_err(bad);
        assert_eq!(error.status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let too_many = (1..=101)
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    assert!(parse_inventory_id_filter("correspondent", Some(too_many)).is_err());
}

#[test]
fn inventory_filter_queries_are_validated_and_canonicalised() {
    let (canonical, query) =
        canonical_inventory_filter_query("?tag=inbox&q=&ocr_status=failed&correspondent=none")
            .expect("valid");
    assert_eq!(canonical, "ocr_status=failed&tag=inbox&correspondent=none");
    assert_eq!(query.tags_include, vec!["inbox".to_owned()]);
    assert!(query.correspondent.include_none);
    assert_eq!(canonical_inventory_filter_query("").unwrap().0, "");
    for bad in [
        "limit=10",
        "before_id=123",
        "unknown=1",
        "tag=a&tag=b",
        "date_from=27.09.2026",
        "has_error=maybe",
        "document_type=x",
    ] {
        let error = canonical_inventory_filter_query(bad).expect_err(bad);
        assert_eq!(error.status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let long = format!("q={}", "x".repeat(INVENTORY_FILTER_QUERY_MAX_BYTES));
    assert!(canonical_inventory_filter_query(&long).is_err());

    let (format, canonical, _) =
        parse_inventory_export_query("format=json&document_type=3").expect("export query");
    assert_eq!(format, InventoryExportFormat::Json);
    assert_eq!(canonical, "document_type=3");
    assert_eq!(
        parse_inventory_export_query("").unwrap().0,
        InventoryExportFormat::Csv
    );
    assert!(parse_inventory_export_query("format=xml").is_err());
    assert!(parse_inventory_export_query("offset=5").is_err());

    let view = validate_inventory_view(&InventoryViewRequest {
        name: "  Inbox  ".to_owned(),
        query: "tag=inbox".to_owned(),
    })
    .expect("valid view");
    assert_eq!(view, ("Inbox".to_owned(), "tag=inbox".to_owned()));
    for name in ["", "   ", "tab\tname", &"n".repeat(81)] {
        assert!(
            validate_inventory_view(&InventoryViewRequest {
                name: name.to_owned(),
                query: String::new(),
            })
            .is_err(),
            "{name:?}"
        );
    }
}

#[test]
fn inventory_csv_rows_guard_formulas_and_escape() {
    let item = DocumentInventoryItem {
        paperless_document_id: 5,
        title: Some("=HYPERLINK(\"x\")".to_owned()),
        original_file_name: Some("a,b.pdf".to_owned()),
        current_tags: vec!["inbox".to_owned(), "tax".to_owned()],
        ocr_status: "succeeded".to_owned(),
        metadata_status: "queued".to_owned(),
        current_run_status: None,
        last_run_id: None,
        last_error: None,
        next_required_stage: None,
        needs_review: false,
        complete: false,
        document_date: archivist_core::calendar_date(2026, 9, 27),
        detected_language: None,
        detected_language_confidence: None,
        detected_language_source: None,
        last_seen_at: Timestamp::now(),
        correspondent_id: Some(7),
        correspondent_name: Some("ACME".to_owned()),
        document_type_id: None,
        document_type_name: None,
    };
    let row = inventory_csv_row(&item);
    assert!(
        row.starts_with("5,\"'=HYPERLINK(\"\"x\"\")\",\"a,b.pdf\",7,ACME,,,2026-09-27,inbox; tax,")
    );
    assert!(row.ends_with('\n'));
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn inventory_page_keeps_its_boundary_during_sync() {
    let state = security_db_state().await.unwrap();
    let pool = state.pool.clone();
    let (_, session) = harness_user(&pool, "inv-paging", &[Role::Viewer]).await;
    let api = TestApi::new(state);
    let get = async |paging: &str| {
        api.send(
            Method::GET,
            &format!("/api/inventory?q=cursor-example&limit=2&{paging}"),
            &session,
            None,
        )
        .await
    };
    sqlx::query("delete from document_inventory where title = 'cursor-example'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "insert into document_inventory (paperless_document_id, title)
         select n, 'cursor-example' from generate_series(448001, 448004) n
         on conflict (paperless_document_id) do update set title = excluded.title",
    )
    .execute(&pool)
    .await
    .unwrap();
    let first = get("offset=0").await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    assert_eq!(first.body["total"], 4);
    assert_eq!(first.body["items"].as_array().unwrap().len(), 2);
    assert_eq!(first.body["next_before_id"], 448003);
    sqlx::query(
        "insert into document_inventory (paperless_document_id, title)
         values (448005, 'cursor-example')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let after_insert = get("before_id=448003").await;
    assert_eq!(after_insert.body["total"], 5);
    assert_eq!(
        after_insert.body["items"][0]["paperless_document_id"],
        448002
    );
    assert_eq!(
        after_insert.body["items"][1]["paperless_document_id"],
        448001
    );
    assert_eq!(after_insert.body["next_before_id"], Value::Null);
    sqlx::query("delete from document_inventory where title = 'cursor-example' and paperless_document_id >= 448003")
        .execute(&pool).await.unwrap();
    let after_delete = get("before_id=448003").await;
    assert_eq!(after_delete.body["total"], 2);
    assert_eq!(after_delete.body["items"], after_insert.body["items"]);
    for bad in ["before_id=0", "before_id=448003&offset=1"] {
        assert_eq!(get(bad).await.status, StatusCode::BAD_REQUEST);
    }
    sqlx::query("delete from document_inventory where title = 'cursor-example'")
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn inventory_filters_views_and_export_through_the_router() {
    // #447
    let Some(state) = security_db_state().await else {
        return;
    };
    let pool = state.pool.clone();
    sqlx::query(
        "delete from document_inventory where paperless_document_id between 447000 and 447999",
    )
    .execute(&pool)
    .await
    .expect("clear fixtures");
    sqlx::query(
        r#"
            insert into paperless_correspondents (id, name) values (44701, 'ACME Bank')
              on conflict (id) do update set name = excluded.name;
            "#,
    )
    .execute(&pool)
    .await
    .expect("correspondent");
    sqlx::query(
        r#"
            insert into document_inventory (paperless_document_id, title, correspondent_id)
            values (447001, '=SUM(A1)', 44701), (447002, 'Letter', 44701), (447003, 'Other', null)
            "#,
    )
    .execute(&pool)
    .await
    .expect("inventory fixtures");
    let (viewer, viewer_session) = harness_user(&pool, "inv-viewer", &[Role::Viewer]).await;
    let (_, other_session) = harness_user(&pool, "inv-other", &[Role::Viewer]).await;
    let token = harness_token(&pool, viewer, &["inventory:read"]).await;
    let api = TestApi::new(state);

    let list = api
        .send(
            Method::GET,
            "/api/inventory?correspondent=44701",
            &viewer_session,
            None,
        )
        .await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.body);
    assert_eq!(list.body["total"], 2);
    assert_eq!(list.body["items"][0]["correspondent_name"], "ACME Bank");
    let rejected = api
        .send(
            Method::GET,
            "/api/inventory?correspondent=acme",
            &viewer_session,
            None,
        )
        .await;
    assert_eq!(rejected.status, StatusCode::BAD_REQUEST);

    // CSV: header + the two matching rows, formula neutralised.
    let csv = api
        .send(
            Method::GET,
            "/api/inventory/export?correspondent=44701",
            &viewer_session,
            None,
        )
        .await;
    assert_eq!(csv.status, StatusCode::OK);
    assert!(
        csv.headers[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/csv")
    );
    let text = csv.body.as_str().expect("csv text");
    assert_eq!(text.lines().count(), 3, "{text}");
    assert!(text.contains("447001,'=SUM(A1),"), "{text}");
    assert!(!text.contains("447003"));

    // JSON via an API token with inventory:read.
    let json_export = api
        .send(
            Method::GET,
            "/api/inventory/export?format=json&correspondent=none&q=Other",
            &token,
            None,
        )
        .await;
    assert_eq!(json_export.status, StatusCode::OK);
    let rows = json_export.body.as_array().expect("json array");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["paperless_document_id"], 447003);
    let bad_format = api
        .send(
            Method::GET,
            "/api/inventory/export?format=xlsx",
            &token,
            None,
        )
        .await;
    assert_eq!(bad_format.status, StatusCode::BAD_REQUEST);

    let exported: Vec<Value> = sqlx::query_scalar(
        "select metadata from audit_events where event_type = 'inventory.exported' order by created_at",
    )
    .fetch_all(&pool)
    .await
    .expect("export audit");
    assert_eq!(
        exported,
        vec![
            json!({ "format": "csv", "filters": "correspondent=44701" }),
            json!({ "format": "json", "filters": "q=Other&correspondent=none" }),
        ]
    );

    // Saved views: canonicalised, private, unique per user.
    let created = api
        .send(
            Method::POST,
            "/api/inventory/views",
            &viewer_session,
            Some(json!({ "name": "ACME", "query": "?correspondent=44701&ocr_status=failed" })),
        )
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.body);
    assert_eq!(
        created.body["query"],
        "ocr_status=failed&correspondent=44701"
    );
    let view_id = created.body["id"].as_str().unwrap().to_owned();
    let duplicate = api
        .send(
            Method::POST,
            "/api/inventory/views",
            &viewer_session,
            Some(json!({ "name": "acme", "query": "" })),
        )
        .await;
    assert_eq!(duplicate.status, StatusCode::CONFLICT);
    let invalid = api
        .send(
            Method::POST,
            "/api/inventory/views",
            &viewer_session,
            Some(json!({ "name": "Bad", "query": "limit=5" })),
        )
        .await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    let others = api
        .send(Method::GET, "/api/inventory/views", &other_session, None)
        .await;
    assert_eq!(others.body["items"], json!([]));
    let foreign = api
        .send(
            Method::DELETE,
            &format!("/api/inventory/views/{view_id}"),
            &other_session,
            None,
        )
        .await;
    assert_eq!(foreign.status, StatusCode::NOT_FOUND);
    let renamed = api
        .send(
            Method::PUT,
            &format!("/api/inventory/views/{view_id}"),
            &viewer_session,
            Some(json!({ "name": "ACME failures", "query": "correspondent=44701" })),
        )
        .await;
    assert_eq!(renamed.status, StatusCode::OK, "{}", renamed.body);
    let listed = api
        .send(Method::GET, "/api/inventory/views", &viewer_session, None)
        .await;
    assert_eq!(listed.body["items"][0]["name"], "ACME failures");
    let deleted = api
        .send(
            Method::DELETE,
            &format!("/api/inventory/views/{view_id}"),
            &viewer_session,
            None,
        )
        .await;
    assert_eq!(deleted.status, StatusCode::OK);
    let token_views = api
        .send(Method::GET, "/api/inventory/views", &token, None)
        .await;
    assert_eq!(token_views.status, StatusCode::FORBIDDEN);

    sqlx::query(
        "delete from document_inventory where paperless_document_id between 447000 and 447999",
    )
    .execute(&pool)
    .await
    .expect("clean fixtures");
}
