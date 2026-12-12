//! Durable, idempotent Paperless workflow tag delivery for terminal jobs.
use super::*;

pub(crate) async fn enqueue_terminal_tags_tx(
    tx: &mut Transaction<'_, Postgres>,
    job_id: Uuid,
    outcome: &str,
) -> Result<()> {
    sqlx::query(
        "insert into workflow_tag_updates(job_id, outcome, archive_identity)
         select id, $2, tag_archive_identity from jobs where id = $1
           and tag_writes_allowed and tag_archive_identity is not null
         on conflict (job_id) do nothing",
    )
    .bind(job_id)
    .bind(outcome)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub struct WorkflowTagUpdate {
    pub job_id: Uuid,
    pub delivery_id: Uuid,
    pub document_id: i32,
    pub stage: Stage,
    pub outcome: String,
    pub final_stage: bool,
}

/// A delivery lease expires even if the worker exits during the HTTP call.
/// A new run supersedes prior tag plans for the same document.
pub async fn claim_workflow_tag_update(
    pool: &DbPool,
    archive: &str,
) -> Result<Option<WorkflowTagUpdate>> {
    let row = sqlx::query(
        r#"
        with due as (
          select u.job_id, j.paperless_document_id, j.stage,
                 not exists(select 1 from jobs later where later.run_id = j.run_id
                              and later.stage_priority > j.stage_priority) as final_stage
            from workflow_tag_updates u
            join jobs j on j.id = u.job_id
            join pipeline_runs r on r.id = j.run_id
           where u.available_at <= now() and u.archive_identity = $1
             and j.status = case when u.outcome = 'failed' then 'failed' else 'succeeded' end
             and not exists (
               select 1 from pipeline_runs newer
                where newer.paperless_document_id = r.paperless_document_id
                  and (newer.created_at, newer.id) > (r.created_at, r.id)
             )
           order by u.available_at, u.job_id for update of u skip locked limit 1
        )
        update workflow_tag_updates u
           set delivery_id = uuidv7(), available_at = now() + interval '2 minutes'
          from due where u.job_id = due.job_id
        returning u.job_id, u.delivery_id, u.outcome, due.paperless_document_id,
                  due.stage, due.final_stage
        "#,
    )
    .bind(archive)
    .fetch_optional(pool)
    .await?;
    row.map(|row| {
        Ok(WorkflowTagUpdate {
            job_id: row.try_get("job_id")?,
            delivery_id: row.try_get("delivery_id")?,
            document_id: row.try_get("paperless_document_id")?,
            stage: row.try_get::<String, _>("stage")?.parse()?,
            outcome: row.try_get("outcome")?,
            final_stage: row.try_get("final_stage")?,
        })
    })
    .transpose()
}

pub async fn acknowledge_workflow_tag_update(
    pool: &DbPool,
    update: &WorkflowTagUpdate,
) -> Result<()> {
    sqlx::query("delete from workflow_tag_updates where job_id = $1 and delivery_id = $2")
        .bind(update.job_id)
        .bind(update.delivery_id)
        .execute(pool)
        .await?;
    Ok(())
}
