//! Connection pool and schema migrations.

use super::*;

pub async fn connect(database_url: &str, max_connections: u32) -> Result<DbPool> {
    PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_secs(10))
        .connect(database_url)
        .await
        .context("connect to PostgreSQL")
}

/// Settings and the usage view are already present on 0062. The worker
/// also needs catalog publication (0063) and both cursor changes (0064).
/// Probe the actual relations so a worker needs no access to SQLx's ledger.
pub async fn require_worker_schema(pool: &DbPool) -> Result<()> {
    let ready: bool = sqlx::query_scalar(
        "select to_regclass('pipeline_ai_usage') is not null
            and to_regclass('paperless_catalog_sync') is not null
            and (select count(*) = 4 from pg_catalog.pg_attribute
                  where attrelid in (to_regclass('paperless_sync_state'),
                                     to_regclass('paperless_trigger_progress'))
                    and attname in ('tag_binding_hash', 'highest_tag_id')
                    and not attisdropped)",
    )
    .fetch_one(pool)
    .await?;
    anyhow::ensure!(ready, "waiting for database migration 0064");
    Ok(())
}

pub async fn migrate(pool: &DbPool) -> Result<()> {
    let migrations_dir =
        std::env::var("ARCHIVIST_MIGRATIONS_DIR").unwrap_or_else(|_| "migrations".to_owned());
    sqlx::migrate::Migrator::new(Path::new(&migrations_dir))
        .await
        .with_context(|| format!("load database migrations from {migrations_dir}"))?
        .run(pool)
        .await
        .context("run database migrations")
}
