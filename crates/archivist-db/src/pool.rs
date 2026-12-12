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

/// The settings row can already exist while the API is upgrading an old DB.
/// Migration 0062 installs the usage view last, after the claim, prompt and
/// trigger changes needed by this worker. Wait before any startup repair.
pub async fn require_worker_schema(pool: &DbPool) -> Result<()> {
    let ready: bool = sqlx::query_scalar("select to_regclass('pipeline_ai_usage') is not null")
        .fetch_one(pool)
        .await?;
    anyhow::ensure!(ready, "waiting for database migration 0062");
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
