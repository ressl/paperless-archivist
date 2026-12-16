//! Exercise migration 0045 on both the original shipped prompts and user edits.
//!
//! Run locally with `DATABASE_URL=postgres://... cargo test -p archivist-db -- --ignored`.

use archivist_core::Stage;
use archivist_db::{DbPool, connect, get_active_prompt, migrate};
use sqlx::Executor;

const UPGRADE: &str = include_str!("../../../migrations/0045_upgrade_default_prompts.sql");

async fn upgraded_prompts(customize: bool) -> DbPool {
    let url = std::env::var("DATABASE_URL").expect("use a disposable PostgreSQL database");
    // Keep the temporary table and the application's get_active_prompt queries
    // on one connection. Other tests can truncate users cascade, removing even
    // seeded prompts. Later migrations also change which prompt is active.
    let pool = connect(&url, 1).await.expect("connect test database");
    migrate(&pool).await.expect("apply migrations");
    let mut tx = pool.begin().await.unwrap();
    tx.execute("create temporary table prompts (like prompts including all)")
        .await
        .unwrap();
    for seed in [
        include_str!("../../../migrations/0008_default_prompt_pack.sql"),
        include_str!("../../../migrations/0021_metadata_prompt_seed.sql"),
        include_str!("../../../migrations/0026_metadata_prompt_seed_refresh.sql"),
        include_str!("../../../migrations/0028_drop_legacy_prompt_stages.sql"),
    ] {
        sqlx::raw_sql(seed).execute(&mut *tx).await.unwrap();
    }
    if customize {
        tx.execute("update prompts set content = 'My ' || stage where active")
            .await
            .unwrap();
    }
    tx.execute(
        "insert into prompts (stage, name, version, content, active, experiment_group)
        values ('metadata', 'trial', 1, 'Trial A', true, 'A')",
    )
    .await
    .unwrap();
    for _ in 0..2 {
        sqlx::raw_sql(UPGRADE).execute(&mut *tx).await.unwrap();
    }
    let trial: String = sqlx::query_scalar(
        "select content from prompts where stage = 'metadata' and experiment_group = 'A' and active",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(trial, "Trial A");
    tx.commit().await.unwrap();
    pool
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn migration_upgrades_seeded_default_prompts_to_v1_13_0() {
    let pool = upgraded_prompts(false).await;

    let meta = get_active_prompt(&pool, Stage::Metadata)
        .await
        .expect("query active metadata prompt")
        .expect("an active metadata prompt exists");
    assert_eq!(meta.version, 2);
    assert!(
        meta.content.contains("null is how you omit a key"),
        "active metadata prompt should be the v1.13.0 text after migrate()"
    );
    assert!(
        !meta
            .content
            .contains("It is always better to omit a key, return null, or return []"),
        "the old 0008 metadata default must no longer be active"
    );

    let ocr = get_active_prompt(&pool, Stage::Ocr)
        .await
        .expect("query active ocr prompt")
        .expect("an active ocr prompt exists");
    assert_eq!(ocr.version, 3);
    assert!(
        ocr.content.contains("[blank page]"),
        "active ocr prompt should be the v1.13.0 text after migrate()"
    );
}

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn migration_keeps_edited_prompts_active() {
    let pool = upgraded_prompts(true).await;
    for (stage, version) in [(Stage::Metadata, 1), (Stage::Ocr, 2)] {
        let prompt = get_active_prompt(&pool, stage).await.unwrap().unwrap();
        assert_eq!(prompt.content, format!("My {stage}"));
        assert_eq!(prompt.version, version);
    }
}
