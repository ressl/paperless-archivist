//! Document chat input validation tests.

use crate::*;

#[test]
fn validates_chat_document_id_filters() {
    assert_eq!(
        normalize_chat_document_ids(Some(vec![2, 2, 3]))
            .expect("valid ids")
            .expect("some ids"),
        vec![2, 3]
    );
    assert!(
        normalize_chat_document_ids(Some(vec![0]))
            .expect_err("zero is rejected")
            .status
            == StatusCode::BAD_REQUEST
    );
    assert!(
        normalize_chat_document_ids(Some(vec![1; MAX_CHAT_DOCUMENT_FILTER_IDS + 1]))
            .expect_err("oversized filter is rejected")
            .status
            == StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn chat_exchanges_roll_back_on_source_failure_and_commit_in_pairs() {
    let Ok(url) = std::env::var("DATABASE_URL") else {
        return;
    };
    let pool = connect(&url, 4).await.unwrap();
    migrate(&pool).await.unwrap();
    let state = AppState {
        pool,
        ..test_support::api_text_test_state()
    };
    let session_id = create_document_chat_session(&state.pool, "pairs", None)
        .await
        .unwrap();
    let question = |text: &str| PreparedChatQuestion {
        session_id,
        question: text.to_owned(),
        document_ids: None,
        max_sources: 1,
        settings: RuntimeSettings::default(),
        provider: test_support::make_api_provider(AiProviderKind::Ollama),
        actor_type: "user".to_owned(),
        actor_id: None,
    };
    let answer = |text: &str| AiResponse {
        text: text.to_owned(),
        model: "test".to_owned(),
        provider: "ollama".to_owned(),
        raw_response: Value::Null,
        duration_ms: 1,
    };
    let mut sources = [DocumentChatSource {
        paperless_document_id: 7,
        title: None,
        // PostgreSQL rejects NUL in text. Both messages have already been
        // inserted by the time the source fails.
        snippet: "invalid\0snippet".to_owned(),
        score: 0.5,
        source_kind: "ocr".to_owned(),
    }];
    let (q1, a1) = (question("Q1"), answer("A1"));
    assert!(
        persist_chat_exchange(&state, &q1, &sources, &a1, true)
            .await
            .is_err()
    );
    assert!(
        list_document_chat_messages(&state.pool, session_id)
            .await
            .unwrap()
            .is_empty()
    );

    sources[0].snippet = "valid".to_owned();
    let sources = [
        sources[0].clone(),
        DocumentChatSource {
            paperless_document_id: 42,
            title: Some("Zürich".to_owned()),
            snippet: "First line\nSecond line".to_owned(),
            score: 0.875,
            source_kind: "paperless_content".to_owned(),
        },
    ];
    let (q2, a2) = (question("Q2"), answer("A2"));
    let (one, two) = tokio::join!(
        persist_chat_exchange(&state, &q1, &sources, &a1, true),
        persist_chat_exchange(&state, &q2, &sources, &a2, false),
    );
    one.unwrap();
    two.unwrap();
    let messages = list_document_chat_messages(&state.pool, session_id)
        .await
        .unwrap();
    assert_eq!(messages.len(), 4);
    assert!(
        messages
            .windows(2)
            .all(|pair| pair[0].created_at < pair[1].created_at)
    );
    for pair in messages.as_chunks::<2>().0 {
        assert_eq!(pair[0].role, "user");
        assert_eq!(pair[1].role, "assistant");
        assert_eq!(pair[1].content, pair[0].content.replace('Q', "A"));
        assert!(pair[0].sources.is_empty());
        assert_eq!(pair[1].sources.len(), 2);
        assert_eq!(pair[1].sources[0].paperless_document_id, 42);
        assert_eq!(pair[1].sources[0].title.as_deref(), Some("Zürich"));
        assert_eq!(pair[1].sources[0].snippet, "First line\nSecond line");
        assert_eq!(pair[1].sources[1].snippet, "valid");
        assert!(pair[1].sources[1].title.is_none());
        let individual = archivist_db::list_document_chat_sources(&state.pool, pair[1].id)
            .await
            .unwrap();
        assert_eq!(json!(pair[1].sources), json!(individual));
        assert_eq!(
            pair[1].metadata.as_ref().unwrap()["user_message_id"],
            json!(pair[0].id)
        );
    }
    let events: i64 = sqlx::query_scalar(
        "select count(*) from audit_events where event_type = 'chat.message_created'
           and after->>'session_id' = $1",
    )
    .bind(session_id.to_string())
    .fetch_one(&state.pool)
    .await
    .unwrap();
    assert_eq!(events, 2);
    sqlx::query("delete from document_chat_sessions where id = $1")
        .bind(session_id)
        .execute(&state.pool)
        .await
        .unwrap();
}
