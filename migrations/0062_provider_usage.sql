-- Keep provider accounting independent of the single trace per job.
-- No request text, OCR text or raw response is copied here.
create table ai_provider_calls (
    id uuid primary key default uuidv7(),
    run_id uuid not null references pipeline_runs(id) on delete cascade,
    job_id uuid references jobs(id) on delete set null,
    stage text not null,
    purpose text not null,
    provider text not null,
    model text not null,
    duration_ms integer not null,
    input_tokens bigint not null,
    output_tokens bigint not null,
    created_at timestamptz not null default now()
);
create index ai_provider_calls_range_idx on ai_provider_calls(created_at);
create index ai_provider_calls_job_idx on ai_provider_calls(job_id);
create index ai_provider_calls_run_idx on ai_provider_calls(run_id);

alter table ai_artifacts add column metered_separately boolean not null default false;

-- Preserve historical usage and older workers during a rolling upgrade.
create view pipeline_ai_usage as
    select id, provider, model, stage, run_id, job_id, created_at, duration_ms,
           input_tokens, output_tokens, 'artifact'::text as purpose
      from ai_artifacts where not metered_separately
    union all
    select id, provider, model, stage, run_id, job_id, created_at, duration_ms,
           input_tokens, output_tokens, purpose
      from ai_provider_calls;
