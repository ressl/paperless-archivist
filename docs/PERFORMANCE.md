# Performance And Sizing

Paperless Archivist is designed for real Paperless-ngx archives. The main
scaling dimensions are document inventory size, queued jobs, model latency, and
Paperless API latency.

## Benchmark Scope

The default sizes are 10,000, 50,000 and 100,000 documents. Each fixture has
up to 10,000 runs with an OCR job and a metadata job per run. The nine
query plans cover the following operations.

- Dashboard backlog counts and job activity over the past day.
- First inventory page and the same final 100 documents reached by deep
  offset and by `before_id`. Page timings cover the row query only. The API
  also reads settings, requests a lookahead row and counts matching documents.
- Three independent worker candidate scans for expired leases, retries and
  queued jobs. Each selects up to 16 rows. The full claim also updates jobs,
  runs and inventory, and shares the limit across passes.
- Auto-selection of up to 500 candidates with a tag exclusion and the
  failed-run cooldown. Stage eligibility is evaluated separately in Rust.

The benchmark does not call Paperless or model providers. It isolates the
PostgreSQL query paths that determine UI responsiveness and worker queue
throughput.

## Running The Benchmark

Docker is required. The script starts an isolated PostgreSQL 18 container,
applies each migration in its own transaction and generates synthetic data.
It replaces `target/perf/postgres-inventory-benchmark.txt` only after every
requested size succeeds. Set `REPORT_FILE` to keep separate runs.

```bash
scripts/perf/run_postgres_inventory_benchmark.sh
```

Use smaller or larger datasets:

```bash
BENCH_SIZES="10000 50000" scripts/perf/run_postgres_inventory_benchmark.sh
BENCH_SIZES="100000" scripts/perf/run_postgres_inventory_benchmark.sh
```

The report includes `EXPLAIN (ANALYZE, BUFFERS)` for each query. The SQL
requires an empty, migrated database and rolls back each fixture. The wrapper
compacts the three empty tables between sizes to keep earlier runs from
inflating later scans. Keep these measurements on a disposable instance.
CI runs two small sizes as a compatibility check without timing thresholds.

## GA Indexes

The v1.0 GA migration adds indexes for large-archive paths:

- `document_inventory_current_run_idx`
- `document_inventory_incomplete_idx`
- `document_inventory_current_tags_gin_idx`
- `jobs_created_at_idx`
- `jobs_status_updated_at_idx`
- `ai_artifacts_created_at_idx`
- `pipeline_runs_trigger_created_idx`

These complement the primary keys and existing status, lease, review, audit,
chat, and modified-timestamp indexes.

## Practical Sizing

| Archive size | API replicas | Worker replicas | Worker concurrency | PostgreSQL guidance |
| --- | ---: | ---: | ---: | --- |
| Up to 10k documents | 1 | 1 | 1-2 | 2 vCPU, 2-4 GB RAM |
| 10k-50k documents | 1-2 | 1-2 | 2-4 | 4 vCPU, 4-8 GB RAM |
| 50k-100k documents | 2 | 2+ | 4+ | 4-8 vCPU, 8+ GB RAM |

Model inference is usually the bottleneck. For local Ollama, size GPU/VRAM for
the selected text and vision models before increasing worker concurrency.

### SGLang/MiniMax M3 measured profile

The built-in `sglang-minimax-m3` provider uses a measured conservative profile:

- worker concurrency `1` (still clamped by the global
  `ARCHIVIST_WORKER_CONCURRENCY` hard upper cap)
- request timeout `180` seconds
- maximum output `4096` tokens
- structured output `auto` (strict JSON Schema where the consumer supplies it)
- reasoning unset/disabled by default

This reserves one of the reviewed runtime's two request slots for interactive
Prompt Tester, Provider Test, or Document Chat traffic. With structured output
`auto`, one high-level call may make a schema request and one bounded
compatibility retry. The Worker lease is therefore at least 420 seconds
(`2 × 180 + 60`), covering both per-request timeouts plus its safety margin.
Do not raise Worker concurrency merely because a short parallel smoke
succeeds: offering four Worker requests to the two-slot runtime reduced Worker
throughput by about 13% versus two while increasing p50 latency from 1.01 to
2.82 seconds. See the public-safe
[capacity report](performance/2026-07-17-sglang-minimax-m3-capacity.md) for
method, p50/p95, throughput, timeout/error rates, the mixed application-path
E2E gate, retry bounds, and the revalidation command.

This profile is evidence for the exact reviewed pins and two request slots,
not a general SGLang capacity promise. Follow the
[M3 operations runbook](OPERATIONS.md#sglangminimax-m3-operations) for the
validation order and symptom-specific timeout, parser, schema, authentication,
and NetworkPolicy diagnostics before changing the profile.

### OCR vision fallback lease fencing

One OCR page can involve three high-level provider calls when an Ollama vision
runtime crashes: the primary vision request, local model discovery through
`/api/tags`, and one fallback vision request. The Worker renews its
owner-scoped database lease immediately before each call. It does not rely on
one lease window to cover the whole chain. Model discovery uses the same
resolved `request_timeout_seconds` as the primary and fallback clients, so each
step is bounded by the timeout used to size the lease.

If any renewal reports that another Worker owns the job, the protected network
future is never polled. OCR exits without writing a page cache entry, fallback
success audit, job completion, review, or Paperless apply result. Search Worker
logs for `OCR lease lost` and the structured `vision_phase` value (`primary`,
`model_discovery`, or `fallback`) to locate the boundary. Persistent lease loss
usually means Worker replicas or database latency exceed the configured model
capacity; inspect expired leases and queue age before raising concurrency.

### Paperless inventory sync (#408)

The API and worker request summary fields from `/api/documents/` in pages of
100 with `truncate_content=true`. Both build a tag ID lookup, sort documents
by ID, and send up to 500 rows per insert or update statement. A repeated ID
starts a new statement. Unchanged inventory rows skip the physical update.

The two paths have different transaction boundaries.

- A manual API sync publishes catalogs, inventory and its cursor in one
  transaction. Locks can span the full scan even with batched statements.
- The worker commits the catalog first and checks that the scan is still
  current before each inventory transaction of at most 500 documents.
  Trigger requests must be durable before the poller advances its cursor.
  A later attempt can replay an interrupted window.

See [sync and maintenance](OPERATIONS.md#paperless-sync-and-maintenance)
for the initial full scan, overlap and cases that invalidate a delta cursor.

A separate local HTTP experiment timed `POST /api/paperless/sync-metadata`
with PostgreSQL 18.7, a simulated Paperless service and the workflow paused.
It compared repeated full syncs of unchanged data before and after batching.

| Additional fixture data | Repetitions | Earlier median | Batched median |
| --- | ---: | ---: | ---: |
| 5,200 documents | 5 | 1,345 ms | 143 ms |
| 1,600 each of tags, correspondents, types and custom fields | 3 | 1,376 ms | 124 ms |

The document sample retained identical values and row versions. The catalog
test also removed all 6,400 extra entries upstream and verified their removal
after a successful refresh. These timings include local HTTP and database
work. Latency, change volume and archive size will affect a real deployment.

### Claim query plan (#412)

The three candidate scans in `claim_jobs` can use `jobs_lease_until_idx`,
`idx_jobs_claim_retry` (migration 0053) and `idx_jobs_claim`, respectively.
The database test `claim_job_passes_use_ordered_indexes` in
`crates/archivist-db/tests/claim_jobs_stale_lease.rs` disables sequential
and bitmap scans to verify that an ordered path exists for each pass.
With normal planner settings, PostgreSQL may prefer a bitmap scan and
a sort for a small number of expired leases. Inspect the actual plan and
buffer counts with representative data.

## Operational Targets

Use these as practical targets, not strict promises:

- dashboard initial load under a few seconds on 50k documents
- inventory page query under a few hundred milliseconds on indexed PostgreSQL
- worker claim query under a few hundred milliseconds with a normal queue
- sync throughput limited mostly by Paperless REST API response time
- OCR/tagging throughput limited mostly by model latency

If the database is slow, inspect:

- missing PostgreSQL autovacuum/analyze
- excessive job history without retention
- very deep inventory offsets
- slow storage for PostgreSQL
- too many concurrent workers for the model provider

## Inventory Query Snapshot

One local run on PostgreSQL 18.7 (Apple Silicon) used migrations through
0064 and the default sizes in ascending order. The wrapper used a local
PostgreSQL socket in place of Docker for this measurement. Values are
PostgreSQL execution times in milliseconds for a single run per size.
They exclude fixture creation, planning, HTTP and model calls.

| Documents | Backlog | First page | Last via offset | Last via cursor | Job activity | Auto-selector |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 2.725 | 0.061 | 5.028 | 0.058 | 2.773 | 2.956 |
| 50,000 | 9.871 | 0.057 | 19.101 | 0.105 | 2.695 | 2.744 |
| 100,000 | 29.833 | 0.086 | 59.064 | 0.058 | 2.392 | 3.036 |

The worker passes each returned 16 candidates from 20,000 jobs.

| Documents | Expired leases | Retries | Queued |
| ---: | ---: | ---: | ---: |
| 10,000 | 0.445 | 0.100 | 0.065 |
| 50,000 | 0.358 | 0.063 | 0.042 |
| 100,000 | 0.991 | 0.077 | 0.070 |

Prefer the cursor for sequential navigation. The offset query reads past
all preceding documents. The cursor can start at the requested ID. Filters
and the separate total count can still dominate the API response time.

## GA Benchmark Snapshot

The historical run below used an earlier schema and a single worker claim
query. Its fixture and claim timings differ from the current benchmark.

The v1.0 GA benchmark was run with:

```bash
BENCH_SIZES="10000 50000" scripts/perf/run_postgres_inventory_benchmark.sh
```

Report path:

```text
target/perf/postgres-inventory-benchmark.txt
```

Observed PostgreSQL 18 query timings on the local Docker benchmark:

| Dataset | Backlog counts | First inventory page | Deep inventory page | Job activity | Worker claim | Auto-selector scan |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10k docs | 1.7 ms | 0.1 ms | 1.0 ms | 4.9 ms | 33.9 ms | 0.4 ms |
| 50k docs | 8.4 ms | 0.2 ms | 5.0 ms | 4.7 ms | 34.4 ms | 0.3 ms |

The worker claim benchmark used 70k synthetic jobs. Model calls and Paperless API
latency are not included in these timings.

## Retention

Long-running systems should configure artifact retention and audit retention
according to local policy. Keeping raw AI artifacts forever is rarely needed and
can increase database size quickly.
