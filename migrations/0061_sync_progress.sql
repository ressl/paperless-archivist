-- A reservation is not a confirmed Paperless write.
alter table document_inventory
  add column completion_claim_id uuid,
  add column completion_claim_until timestamptz;

-- The API inventory mirror and the worker consume different things. The
-- first worker poll after upgrade replays a full scan, even after a UI sync.
create table paperless_trigger_progress (
    archive_identity text primary key,
    last_cursor timestamptz not null
);

-- Keep requests that could not join a run covering the requested stages.
create table paperless_pending_triggers (
    archive_identity text not null,
    paperless_document_id integer not null,
    modified_at timestamptz,
    stages jsonb not null,
    trigger_tag text not null,
    primary key (archive_identity, paperless_document_id)
);
