-- Distinguish two attempts to apply the same review, even for identical bodies.
alter table review_items
  add column apply_claim_id uuid,
  add column initial_decision text check (initial_decision in ('approved','edited','rejected'));

-- Recover actual user decisions where history is still available. An applied
-- review alone does not establish whether a user approved or edited it.
with decisions as (
  select distinct on (metadata->>'review_id')
         metadata->>'review_id' as id, split_part(event_type, '.', 2) as decision
  from audit_events
  where actor_type = 'user' and event_type in ('review.approved','review.edited','review.rejected')
  order by metadata->>'review_id', chain_position
)
update review_items ri set initial_decision = d.decision
from decisions d where d.id = ri.id::text;

-- Delivery of completion/failure tags is retried separately from the job.
alter table jobs
  add column tag_archive_identity text,
  add column tag_writes_allowed boolean not null default false;

create index paperless_apply_job_unsettled on paperless_apply_intents(job_id)
  where review_id is null and finalized_at is null;

create table workflow_tag_updates (
  job_id uuid primary key references jobs(id) on delete cascade,
  outcome text not null check (outcome in ('failed','completed','skipped')),
  archive_identity text,
  available_at timestamptz not null default now(),
  delivery_id uuid
);
create index workflow_tag_updates_due on workflow_tag_updates(available_at, job_id);
