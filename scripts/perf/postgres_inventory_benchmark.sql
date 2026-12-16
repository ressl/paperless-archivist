\set ON_ERROR_STOP on
\timing on

-- Run only on a disposable database after migrations. Refuse to mix
-- synthetic data with an archive, even if the caller bypasses the wrapper.
begin;
do $$
begin
  if exists (select from document_inventory) or exists (select from pipeline_runs)
     or exists (select from jobs) or exists (select from ai_artifacts) then
    raise exception 'Inventory benchmark requires an empty, migrated database';
  end if;
end $$;

\echo ''
\echo 'Preparing synthetic archive with' :doc_count 'documents'

insert into document_inventory (
  paperless_document_id, title, original_file_name, current_tags, current_tag_ids,
  ocr_status, metadata_status, complete, document_date, detected_language,
  detected_language_confidence, paperless_modified_at, last_seen_at, updated_at
)
select
  gs,
  'Document ' || gs,
  'document-' || gs || '.pdf',
  array['archive', case when gs % 7 = 0 then 'invoice' else 'letter' end],
  array[1, case when gs % 7 = 0 then 2 else 3 end],
  case when gs % 5 = 0 then 'succeeded' else 'unknown' end,
  case when gs % 15 = 0 then 'succeeded' else 'unknown' end,
  gs % 15 = 0,
  current_date - (gs % 365),
  case when gs % 3 = 0 then 'de' when gs % 3 = 1 then 'en' else 'fr' end,
  0.9,
  now() - make_interval(secs => gs % 100000),
  now(),
  now() - make_interval(secs => gs % 100000)
from generate_series(1, :'doc_count'::integer) as gs;

-- Realistic cross-run priorities and two stages per run. Leave some OCR
-- jobs queued so the prior-stage guard must exclude their metadata jobs.
insert into pipeline_runs (paperless_document_id, mode, trigger_tag, status, stages, created_at, updated_at)
select
  gs,
  case when gs % 5 = 0 then 'full_auto'
       when gs % 2 = 0 then 'auto_select_review' else 'manual_review' end,
  case when gs % 3 = 0 then 'auto-selector' else 'manual-batch' end,
  case when gs % 29 = 0 then 'waiting_review'
       when gs % 31 = 0 then 'running'
       when gs % 37 = 0 then 'failed'
       when gs % 7 = 0 then 'succeeded'
       else 'queued' end,
  '["ocr","metadata"]'::jsonb,
  now() - make_interval(secs => gs),
  now() - make_interval(secs => gs % 300)
from generate_series(1, least(:'doc_count'::integer, 10000)) as gs;

insert into jobs (run_id, paperless_document_id, stage, status, attempts, payload,
                  error_message, created_at, updated_at, run_after, lease_owner, lease_until)
select
  r.id,
  r.paperless_document_id,
  s.stage,
  case when s.stage = 'ocr' and not pending_ocr then 'succeeded' else r.status end,
  case when s.stage = 'metadata' and r.status = 'failed' then 3
       when s.stage = 'metadata' and (r.status <> 'queued' or retry) then 1
       when s.stage = 'ocr' and not pending_ocr then 1 else 0 end,
  jsonb_build_object('priority', r.paperless_document_id % 30, 'stage_priority', s.rank),
  case when s.stage = 'metadata' and (r.status = 'failed' or retry) then 'synthetic failure' end,
  r.created_at, r.updated_at, r.updated_at,
  case when s.stage = 'metadata' and r.status = 'running' then 'previous-worker' end,
  case when s.stage = 'metadata' and r.status = 'running'
       then now() + make_interval(secs => case when r.paperless_document_id % 2 = 0 then 60 else -60 end) end
from (
  select *,
         status = 'queued' and paperless_document_id % 4 = 0 as pending_ocr,
         status = 'queued' and paperless_document_id % 13 = 0 and paperless_document_id % 4 <> 0 as retry
    from pipeline_runs
) r
cross join (values (10, 'ocr'), (20, 'metadata')) as s(rank, stage);

update document_inventory di
   set last_run_id = r.id, current_run_status = r.status,
       ocr_status = case when r.status = 'queued' and r.paperless_document_id % 4 = 0
                         then 'queued' else 'succeeded' end,
       metadata_status = case when r.status = 'running' then 'queued' else r.status end,
       needs_review = r.status = 'waiting_review', complete = r.status = 'succeeded'
  from pipeline_runs r
 where r.paperless_document_id = di.paperless_document_id;

analyze document_inventory;
analyze pipeline_runs;
analyze jobs;

\echo ''
\echo 'Backlog counts'
explain (analyze, buffers)
select
  count(*)::bigint as total_documents,
  count(*) filter (where complete)::bigint as complete,
  count(*) filter (where ocr_status not in ('succeeded', 'skipped', 'not_needed'))::bigint as missing_ocr,
  count(*) filter (where needs_review or current_run_status = 'waiting_review')::bigint as waiting_review,
  count(*) filter (where ocr_status = 'failed' or metadata_status = 'failed')::bigint as failed,
  count(*) filter (where current_run_status in ('queued', 'running', 'applying'))::bigint as running,
  count(*) filter (where last_run_id is null)::bigint as never_processed
from document_inventory;

-- Use the same projection for the offset and keyset paths, including
-- catalog lookups. The last 100 IDs are 100 through 1 for both paths.
create temporary view benchmark_inventory_page as
select paperless_document_id, title, original_file_name, current_tags, ocr_status,
       metadata_status, current_run_status, last_run_id, last_error, needs_review,
       complete, has_ocr_completion_tag, has_tagging_completion_tag, has_full_completion_tag,
       document_date, detected_language, detected_language_confidence,
       detected_language_source, last_seen_at, correspondent_id, document_type_id,
       (select c.name from paperless_correspondents c
         where c.id = document_inventory.correspondent_id) as correspondent_name,
       (select t.name from paperless_document_types t
         where t.id = document_inventory.document_type_id) as document_type_name
  from document_inventory;

\echo ''
\echo 'Inventory first page'
explain (analyze, buffers)
select * from benchmark_inventory_page
order by paperless_document_id desc limit 100;

\echo ''
\echo 'Inventory last page with offset'
explain (analyze, buffers)
select * from benchmark_inventory_page
order by paperless_document_id desc
limit 100 offset greatest(:'doc_count'::integer - 100, 0);

\echo ''
\echo 'Inventory last page with before_id'
explain (analyze, buffers)
select * from benchmark_inventory_page
where paperless_document_id < 101
order by paperless_document_id desc limit 100;

\echo ''
\echo 'Dashboard job activity'
explain (analyze, buffers)
select
  count(*) filter (where created_at >= now() - interval '24 hours' and created_at < now())::bigint as jobs_created,
  count(*) filter (where status = 'succeeded' and updated_at >= now() - interval '24 hours' and updated_at < now())::bigint as jobs_succeeded,
  count(*) filter (where status = 'failed' and updated_at >= now() - interval '24 hours' and updated_at < now())::bigint as jobs_failed
from jobs;

-- Mirror claim_jobs_candidate_sql. Each pass measures candidate selection
-- independently, with the full limit. No jobs are dispatched or updated.
create temporary view benchmark_claim_candidates as
select id, status as prior_status, lease_owner as prior_lease_owner,
       attempts as prior_attempts, max_attempts, lease_until, error_message,
       priority, stage_priority, run_after, created_at
  from jobs
 where not exists (
   select 1 from jobs prev
    where prev.run_id = jobs.run_id
      and prev.stage_priority < jobs.stage_priority
      and prev.status in ('queued', 'running', 'waiting_review', 'failed')
 );

\echo ''
\echo 'Worker candidates with expired leases'
explain (analyze, buffers)
select id, prior_status, prior_lease_owner, prior_attempts from benchmark_claim_candidates
where prior_status = 'running' and lease_until < now() and prior_attempts < max_attempts
order by lease_until for update skip locked limit 16;

\echo ''
\echo 'Worker candidates for retry'
explain (analyze, buffers)
select id, prior_status, prior_lease_owner, prior_attempts from benchmark_claim_candidates
where prior_status = 'queued' and error_message is not null and prior_attempts > 0 and run_after <= now()
order by priority, stage_priority, run_after, created_at for update skip locked limit 16;

\echo ''
\echo 'Worker candidates in the queue'
explain (analyze, buffers)
select id, prior_status, prior_lease_owner, prior_attempts from benchmark_claim_candidates
where prior_status = 'queued' and run_after <= now()
order by priority, stage_priority, run_after, created_at for update skip locked limit 16;

\echo ''
\echo 'Auto-selector candidate scan with exclusion tag and failure cooldown'
explain (analyze, buffers)
select di.paperless_document_id, di.ocr_status, di.metadata_status,
       di.has_ocr_completion_tag, di.has_tagging_completion_tag, di.has_full_completion_tag
from document_inventory di
where coalesce(di.current_run_status, '') not in ('queued', 'running', 'waiting_review', 'applying')
  and (di.completion_claim_until is null or di.completion_claim_until <= now())
  and di.paperless_document_id > 0
  and not exists (
    select 1 from unnest(array['archive-skip']) as r(name), unnest(di.current_tags) as t(name)
    where lower(r.name collate pg_unicode_fast) = lower(btrim(t.name) collate pg_unicode_fast)
  )
  and not exists (
    select 1 from (
      select count(*) as failed_runs, max(coalesce(fr.finished_at, fr.updated_at)) as last_failed_at
        from pipeline_runs fr
       where fr.paperless_document_id = di.paperless_document_id and fr.status = 'failed'
         and fr.created_at > coalesce((
           select max(sr.created_at) from pipeline_runs sr
            where sr.paperless_document_id = di.paperless_document_id and sr.status = 'succeeded'
         ), '-infinity'::timestamptz)
    ) f
    where f.failed_runs >= 5
       or (f.failed_runs > 0 and f.last_failed_at > now() -
           make_interval(secs => 3600 * power(2, least(f.failed_runs - 1, 10))))
  )
order by di.paperless_document_id
limit 500;

rollback;
