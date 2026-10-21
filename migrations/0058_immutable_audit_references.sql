-- #462: Audit hashes cover these immutable identifiers. Run/job retention must
-- never rewrite them through ON DELETE SET NULL; audit history outlives them.
alter table audit_events drop constraint if exists audit_events_run_id_fkey;
alter table audit_events drop constraint if exists audit_events_job_id_fkey;
