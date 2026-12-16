-- A document can retain its modified timestamp when a tag is renamed.
-- Track how each consumer interpreted tag ids at its own last successful
-- scan. Nulls on upgrade cause one full scan for each consumer.
alter table paperless_sync_state
    add column tag_binding_hash bytea,
    add column highest_tag_id integer;

alter table paperless_trigger_progress
    add column tag_binding_hash bytea,
    add column highest_tag_id integer;
