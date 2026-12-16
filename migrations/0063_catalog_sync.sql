-- Both the API sync and the worker replace the same four local catalogs.
-- Allocate the scan number before HTTP. Publishing a successful newer scan
-- fences an older response, even if the newer catalog is completely empty.
-- This single row is independent of document and trigger cursors.
create table paperless_catalog_sync (
    singleton boolean primary key default true check (singleton),
    issued bigint not null,
    published bigint not null default 0 check (published <= issued)
);
