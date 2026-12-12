# Paperless Archivist API Reference

Status: implemented API surface for the current product branch
Contract: [`openapi/openapi.yaml`](../openapi/openapi.yaml)

Paperless Archivist exposes one HTTP API from the Rust/Axum service. The React
frontend talks only to `/api/*`; Paperless-ngx, Ollama, OpenAI, Anthropic, and
other providers are reached exclusively from backend or worker code.

## Authentication

Browser users authenticate with either local credentials or OIDC:

- `POST /api/auth/login`
- `GET /api/auth/oidc/config`
- `GET /api/auth/oidc/login`
- `GET /api/auth/oidc/callback`
- server-side session storage
- HttpOnly session cookie
- CSRF token returned in the login response and sent as `X-CSRF-Token` on unsafe
  browser requests

Automation can use API tokens:

- `Authorization: Bearer <token>`
- tokens are stored hashed
- scopes are checked against the same internal permission model as roles
- mutable user, token, prompt, and settings operations still require an
  interactive user session for defense-in-depth
- every route declares its permission and the allowed principal kinds once, in
  `crates/archivist-api/src/route_policy.rs`; the OpenAPI operation mirrors it
  as `x-archivist-permission` plus `security` (`cookieSession` only means a
  browser session is required, tokens get `403` regardless of scope), and
  `pnpm contract:routes` fails when a route is undeclared or the two drift

Error responses use JSON:

```json
{ "error": "message" }
```

Common status codes:

- `400`: invalid JSON or invalid request shape
- `401`: missing or invalid authentication
- `403`: authenticated principal lacks permission
- `404`: unknown path or referenced resource (user, API token, prompt, review)
- `409`: the resource is no longer in a state that accepts the request, or a
  required integration (Paperless token, AI provider) is not configured
- `500`: backend, database, Paperless, or provider failure

Audit events written while serving a request record its source IP (honoring
`ARCHIVIST_TRUST_PROXY`) and User-Agent.

## Public Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Process liveness check. |
| `GET` | `/readyz` | Database readiness check. |
| `POST` | `/api/auth/login` | Create a browser session. |
| `POST` | `/api/auth/paperless-login` | Create a browser session through the optional Paperless login bridge. |
| `GET` | `/api/auth/oidc/config` | Return whether SSO is enabled and the login URL. |
| `GET` | `/api/auth/oidc/login` | Start Authorization Code + PKCE and redirect to the OIDC provider. |
| `GET` | `/api/auth/oidc/callback` | Validate the OIDC response and create a browser session. |

`GET /metrics` is an operator integration endpoint, not an unauthenticated
public endpoint. It accepts only the dedicated bearer value configured through
`ARCHIVIST_METRICS_TOKEN`: an unset token returns `503`, a missing or invalid
token returns `401`, and a valid token returns the Prometheus exposition with
`200`. Normal Archivist API bearer tokens are not accepted.

## Auth And Sessions

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/auth/me` | Return the current user, roles, and CSRF token. |
| `POST` | `/api/auth/logout` | Revoke the current browser session. |
| `POST` | `/api/auth/change-password` | Change own password and revoke other sessions. |
| `GET` | `/api/auth/sessions` | List own browser sessions, or all sessions as an administrator. Requires an interactive cookie session; API tokens are rejected regardless of scope. |
| `POST` | `/api/auth/sessions/{id}/revoke` | Revoke a browser session as an administrator. Requires an interactive cookie session; API tokens are rejected regardless of scope. |

## Runtime Settings

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/settings` | Read Paperless, AI, workflow, OCR, tagging, and field settings. |
| `PUT` | `/api/settings` | Save runtime settings plus optional Paperless/provider secret values. |
| `POST` | `/api/settings/test-paperless` | Test the configured Paperless REST connection. |
| `POST` | `/api/notifications/test` | Send a safe webhook test payload using the saved notification settings. |
| `POST` | `/api/model-providers/test` | Test the selected default model provider. |
| `POST` | `/api/model-providers/{name}/models` | List installed models for a configured Ollama provider. |
| `PUT` | `/api/workflow/mode` | Change between manual review, auto-select with review, and full auto. |
| `PATCH` | `/api/workflow/controls` | Update automation pause, dry-run, and hourly/daily limit controls. |
| `GET` | `/api/secret-references` | List secret references without returning secret values. |

`PUT /api/settings` accepts a `RuntimeSettings` object plus optional secret
payloads: `paperless_token`, `provider_secrets`, and
`notification_webhook_url`. Secret values are encrypted into secret references
and are not returned to the frontend after saving.

Settings updates require an interactive administrator cookie session and the
matching `X-CSRF-Token` value. Bearer/API-token authentication is rejected
regardless of token scope. A session-aware client must first read the current
settings, preserve unrelated fields, and send the complete update document.
Copy the `revision` from `GET /api/settings` into `settings.revision` on PUT.
A stale revision returns `409`. Reload the settings and merge your changes
before retrying. Older clients may omit the revision but cannot detect changes
between loading and submitting the form. Set the top-level boolean
`paperless_token_for_active_archive` to `true` to update the active profile's
token when it has a separate connection. The default target is the global
connection.

Default provider records are created for:

- `ollama`
- `ollama-cloud`
- `openai`
- `anthropic`
- `openai-compatible`

Commercial providers require only their API key unless an operator intentionally
changes the model or base URL.

`PATCH /api/workflow/controls` accepts any subset of:

```json
{
  "paused": true,
  "dry_run": true,
  "hourly_document_limit": 10,
  "daily_document_limit": null
}
```

The route requires settings write permission and an interactive user session.
It writes both the normal settings audit event and a workflow-specific audit
event for pause, resume, dry-run, or limit changes.

`POST /api/model-providers/{name}/models` is read-only but intentionally uses
POST so browser-session CSRF protection applies before the backend makes an
outbound provider request. It requires the same settings read permission as the
Settings page plus a browser user session, resolves the saved provider
configuration server-side, and calls Ollama `/api/tags` with a short timeout.
The browser never contacts Ollama directly.

## Prompts

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/prompts` | List prompt versions per stage. |
| `GET` | `/api/prompts/usage` | Return read-only usage counts and last model/provider per prompt version. |
| `GET` | `/api/prompts/experiments` | List metadata experiment results by group. |
| `POST` | `/api/prompts` | Create a new immutable prompt version. |
| `POST` | `/api/prompts/test` | Test a prompt against sample text or a Paperless document without applying changes. |
| `POST` | `/api/prompts/{id}/activate` | Activate a prompt version for its stage and group. |

The pipeline uses prompts for `ocr` and `metadata`. When creating a metadata
version, pass `experiment_group` as `"A"` or `"B"` to keep it in that group.
An omitted or null group selects the default. Activating a version replaces
the active version for the same stage and group across all prompt names.
Creation and activation both write audit events.

`POST /api/prompts/test` calls the configured text provider, parses the output
for the selected stage, runs Rust-side validation, returns raw and parsed
output, and writes a `prompt.tested` audit event. It never patches Paperless.
The optional `provider_name` and `model` select any configured provider/model
for the test; the Prompts page exposes both and uses them for its side-by-side
version comparison (two sequential test calls with the same input).

## Paperless Inventory And Jobs

`GET /api/dashboard/live` returns lightweight processing debug status:
`selector`, `llm`, `paperless`, active runs/jobs, recent retries/failures,
workflow safety state, and the next selector scan estimate. It is intentionally
status-only and does not expose document content or provider secrets.
Active runs and jobs include `trace_id`, which is the pipeline run UUID used in
worker JSON logs and audit correlation.

Inventory and Review responses include an optional `debug_context` object with
selector reason, workflow mode, pause/dry-run state, detected prompt language,
tag output language, run status, next required stage, and last error. The field
is for UI/debugging support and remains safe to display to authenticated users
with the existing inventory/review permissions.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/paperless/sync-metadata` | Synchronize document metadata, tags, correspondents, document types, document dates, modified timestamps, and custom fields from Paperless. Uses configured delta sync when enabled. |
| `GET` | `/api/paperless/consistency` | Compare the Paperless document list with Archivist inventory and report missing local rows, stale local rows, and metadata mismatches. |
| `GET` | `/api/paperless/correspondents` | `{items: [{id, name}], truncated}` from the local metadata mirror (no Paperless call), ordered by name, at most 5000 entries. `inventory:read`. |
| `GET` | `/api/paperless/document-types` | Same for document types. `inventory:read`. |
| `POST` | `/api/paperless/completion-tags/reconcile` | Dry-run or apply completion-tag reconciliation for documents that miss the full completion tag and either have all enabled stage tags or terminal local status (`succeeded`, `skipped`, `not_needed`, `rejected`) for every enabled stage. Status-based writes are rechecked under the per-document run lock; active or review-waiting runs are excluded. An optional `document_ids` list pins apply to a prior dry-run plan. |
| `GET` | `/api/inventory?limit=100&offset=0` | List the local document inventory and per-stage status. Filters: `id`, `q`, `ocr_status`, `metadata_status`, `run_status`, `tag`, `not_tag`, `lang`, `date_from`, `date_to`, `has_error`, `needs_review`, `correspondent`, `document_type` (all AND-ed). |
| `GET` | `/api/inventory/export?format=csv\|json&<filters>` | Stream every row matching the inventory filters as CSV or a JSON array. `inventory:read`; audited as `inventory.exported`; one running export per actor (`429`), 10-minute deadline. |
| `GET` | `/api/inventory/views` | The caller's saved inventory views (`{items: [{id, name, query, created_at, updated_at}]}`). Session only. |
| `POST` | `/api/inventory/views` | Save `{name, query}`. Session only; `409` for a duplicate name (case-insensitive) or more than 50 views. |
| `PUT` | `/api/inventory/views/{id}` | Rename / re-point one of the caller's views. Session only. |
| `DELETE` | `/api/inventory/views/{id}` | Delete one of the caller's views. Session only; another user's view answers `404`. |
| `POST` | `/api/documents/{paperless_document_id}/trigger` | Queue selected stages for one Paperless document. |
| `POST` | `/api/batches/ocr` | Queue OCR for documents missing OCR. |
| `POST` | `/api/batches/full` | Queue the configured full pipeline for open documents. |
| `POST` | `/api/batches/rerun` | Send `{document_ids, stages}` with 1–500 positive document IDs. |
| `POST` | `/api/batches/rerun-failed` | Request both stages for failed documents. |

The document trigger accepts optional `stages` and `mode`, defaulting to the
current workflow settings. It returns `{run_id, created}`. Stage lists are
deduplicated and run in dependency order (`ocr` before `metadata`). Supplying
an empty list or the internal `apply` stage returns `400`. Both rerun endpoints
report `created`, `reused` and their sum `queued`. Reusing an active run leaves
its original stages unchanged.

`correspondent` and `document_type` take comma-separated Paperless ids and/or
`none` (object not set), e.g. `correspondent=12,none`; anything else (or more
than 100 ids) is a `400`. Inventory items carry `correspondent_id`,
`correspondent_name`, `document_type_id` and `document_type_name`, names
resolved from the synced mirror. A saved view's `query` is validated with the
same rules and stored canonicalised (known filter keys only, each once, fixed
order, no `limit`/`offset`); unknown or duplicate keys are a `400`.

## Operations Recovery

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/operations/recovery?older_than_seconds=600` | List stale leases and active runs that have no active jobs. |
| `POST` | `/api/operations/recovery/stale-leases` | Requeue expired running jobs and clear their leases. |
| `POST` | `/api/operations/recovery/stuck-runs` | Complete all-succeeded stuck runs or fail active runs that no longer have active jobs. |

Recovery writes audit events and requires run write permission plus a browser
user session for mutable actions. Request body:

```json
{ "older_than_seconds": 600 }
```

The value is clamped to 60 seconds through 24 hours. Manual recovery
requeues expired leases with attempts remaining. An exhausted job with
a confirmed or reconciled Paperless write can finish without another attempt.

A single-document trigger can request both stages.

```json
{
  "stages": ["ocr", "metadata"],
  "mode": "manual_review"
}
```

When fields are omitted, the API uses the configured workflow stages and
processing mode. Valid processing modes are `manual_review`,
`auto_select_review`, and `full_auto`. The legacy request values `review` and
`autopilot` are accepted for backward compatibility.

Inventory items include language debug fields when detection has run:

```json
{
  "detected_language": "de",
  "detected_language_confidence": 0.92,
  "detected_language_source": "heuristic"
}
```

Runtime settings include `tagging.tag_output_language`, a BCP-47 language tag
used for newly generated business tags. Existing Paperless tags are still
returned exactly as configured.

Paperless sync returns a summary that includes `archive`, `mode`,
`delta_cursor`, and synced object counts. `mode` is one of `full`,
`full_initial`, `delta`, or `full_after_delta_error`. The delta cursor is based
on the sync start time and the configured overlap window, so interrupted or slow
syncs can be retried without skipping recently changed documents.

Completion-tag reconciliation defaults to dry run:

```json
{ "dry_run": true }
```

The response contains `planned` document IDs and tag additions. Send
`{"dry_run": false}` only after reviewing the plan. Reconciliation writes an
audit event and updates Paperless only through the Paperless REST API.

## Dashboard

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/dashboard?range=30d` | Return backlog counts, analytics series, and provider usage. |

Supported ranges are:

- `24h`
- `7d`
- `30d`
- `90d`
- `12m`
- `all`

Response shape:

```json
{
  "counts": {
    "total_documents": 0,
    "complete": 0,
    "missing_ocr": 0,
    "missing_tagging": 0,
    "missing_title": 0,
    "missing_correspondent": 0,
    "missing_document_type": 0,
    "missing_document_date": 0,
    "missing_fields": 0,
    "waiting_review": 0,
    "failed": 0,
    "running": 0,
    "never_processed": 0
  },
  "stats": {
    "generated_at": "2026-05-13T10:00:00Z",
    "selected_range": "30d",
    "available_ranges": [{ "key": "30d", "label": "30 days" }],
    "kpis": {
      "completion_rate": 0.0,
      "open_backlog": 0,
      "failure_rate": 0.0,
      "review_load": 0,
      "running_jobs": 0,
      "throughput": 0
    },
    "comparison": {
      "jobs_created_delta": 0,
      "jobs_succeeded_delta": 0,
      "jobs_failed_delta": 0,
      "open_backlog_delta": 0
    },
    "stage_status": [],
    "throughput_series": [],
    "backlog_series": [],
    "job_status": [],
    "run_status": [],
    "review_status": [],
    "provider_usage": [],
    "quality": {
      "review_decisions": 0,
      "review_approved": 0,
      "review_edited": 0,
      "review_rejected": 0,
      "acceptance_rate": null,
      "uncertainty_reviews": 0,
      "validation_warning_reviews": 0
    }
  }
}
```

The frontend renders these values as KPI tiles, stacked stage status, throughput
series, backlog history, status distribution charts, and provider
usage/token/cost/latency/feedback tables. The quality object summarizes review
acceptance, edits, rejections, and uncertainty routing for the selected range.
Cost estimates use optional per-provider pricing fields in runtime settings.

`GET /api/dashboard` also returns `budget` (#450): `null` unless
`ui.monthly_cost_budget_usd` is set, otherwise the calendar-month (UTC)
estimate `{monthly_budget_usd, warning_percent, month_start,
month_to_date_cost_usd, percent_used, level}` with `level` one of `ok`,
`warning` (>= `ui.cost_budget_warning_percent`, default 80), `exceeded`
(>= 100 %) or `unknown` (no provider has token prices).

## Document Chat

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/chat/sessions` | List document chat sessions visible to the current user. |
| `POST` | `/api/chat/sessions` | Create a document chat session. |
| `GET` | `/api/chat/sessions/{id}` | List messages and stored sources for a chat session. |
| `PATCH` | `/api/chat/sessions/{id}` | Rename a session (`{"title": "..."}`). |
| `DELETE` | `/api/chat/sessions/{id}` | Delete a session with its messages and sources. |
| `POST` | `/api/chat/sessions/{id}/messages` | Ask a question and store the assistant response. |
| `POST` | `/api/chat/sessions/{id}/messages/stream` | Same, but stream the answer as server-sent events. |

Message body:

```json
{
  "question": "Which invoices mention ACME?",
  "document_ids": [12, 98],
  "max_sources": 6
}
```

`document_ids` is optional. Without it, Archivist searches the local inventory,
fetches candidate document content through the Paperless REST API, builds bounded
source snippets, and calls the configured default text provider. The response
contains the answer plus stored source snippets:

```json
{
  "answer": "ACME appears in invoice 12 [doc:12].",
  "sources": [
    {
      "paperless_document_id": 12,
      "title": "ACME invoice",
      "snippet": "Invoice from ACME ...",
      "score": 1.0,
      "source_kind": "paperless_content"
    }
  ]
}
```

`GET /api/chat/sessions` also returns `paperless_base`, the browser-facing
Paperless URL (`public_url`, else `base_url`) for source links
`{paperless_base}/documents/{id}/details`.

Streaming (`POST .../messages/stream`, #449) takes the same body and applies the
same validation; validation and permission errors are ordinary JSON errors
before the stream starts. The `text/event-stream` response carries single-line
JSON payloads:

```text
event: sources
data: {"sources":[{"paperless_document_id":12,"title":"ACME invoice",...}]}

event: delta
data: {"text":"ACME appears in "}

event: done
data: {"session_id":"...","user_message_id":"...","assistant_message_id":"...","answer":"...","sources":[...]}
```

A failure after the stream started ends it with `event: error` and
`data: {"error":"..."}`. The provider is called only by the API; the answer is
generated in a background task and stored even when the client disconnects.
The buffered endpoint stays available. Both endpoints commit the question,
answer, cited sources and audit event together. A stream ending without a
provider completion marker produces an error and leaves no partial exchange
in the session.

Chat requires an authenticated browser session with a role that has chat
permission. Chat session creation, renames, deletions and messages write audit
events (`chat.session_created`, `chat.session_renamed`, `chat.session_deleted`,
`chat.message_created`).

## Review Queue

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/reviews?status=pending&limit=100` | List review items. |
| `POST` | `/api/reviews/{id}/approve` | Apply the worker suggestion. |
| `POST` | `/api/reviews/{id}/reject` | Reject the suggestion. |
| `POST` | `/api/reviews/{id}/edit` | Apply a reviewer-edited `patch`; optional `resolution_token` acknowledges a conflict snapshot. |
| `GET` | `/api/reviews/{id}/conflict-context` | Read current conflicting values and a ten-minute `resolution_token` bound to this review, conflict and user. Session only, `reviews:write`. |
| `POST` | `/api/reviews/batch` | Approve/apply or reject up to 100 review items. |
| `POST` | `/api/reviews/auto-fix-preview` | Preview cleanup, returning counts, a sample and a `preview_token`. |
| `POST` | `/api/reviews/auto-fix` | Confirm the previewed batch with its `preview_token`. |
| `POST` | `/api/reviews/{id}/auto-fix` | Clean up one eligible pending review. |
| `GET` | `/api/reviews/{id}/thumbnail` | Proxied Paperless thumbnail of the review's document (WebP/PNG/JPEG, max 4 MiB). `reviews:read`. |
| `GET` | `/api/reviews/{id}/preview` | Proxied Paperless preview (archive PDF or image, max 32 MiB), `Cache-Control: private, no-store`. `reviews:read`. |
| `GET` | `/api/reviews/retry-options` | Enabled text providers with their metadata default model, the current metadata provider, and metadata prompt versions (without content). `reviews:write`. |
| `POST` | `/api/reviews/{id}/retry` | Reject a pending metadata review and its pending siblings, then queue a manual-review metadata run using the given `provider_name`, `model` and `prompt_id` once. Session only. |

For bulk cleanup, send `{limit}` to the preview endpoint (default 500, range
1–2000), then `{limit, preview_token}` to the confirmation endpoint. The token
covers the complete pending selection, including rows outside the 20-item
sample. A missing or stale token returns `409` before any decisions. Preview
again and inspect the new counts. Check the response's `errors` for individual
failures during execution. Cleanup skips edited or conflicted items, unresolved
references, proposals to create catalog objects and model disagreements.
Single-item cleanup returns `409` for such items.

The preview proxy is keyed by review id, so only documents in the review queue
can be fetched with Archivist's Paperless token. The browser never contacts
Paperless; upstream content types outside the allow-list are refused (502), a
document missing in Paperless returns 404, and a missing Paperless connection
409 `NotConfigured`. Reviews bound to another archive, or legacy reviews without
an archive binding, return `409` before fetching preview bytes.

Retry body (every field optional; omitted fields keep the current
configuration):

```json
{ "provider_name": "ollama", "model": "qwen3:14b", "prompt_id": "0199…" }
```

Unknown or disabled providers, OCR-only providers, non-metadata prompt versions
and non-metadata reviews return 400. An already decided review, a sibling that
is being applied, or another active run for the document returns 409; nothing
changes in that case. The response carries the new `run_id` and the rejected
review ids; audit events `review.rejected` (reason `retry`), `run.created` and
`review.retried` are written in the same transaction.

Edit body:

```json
{
  "patch": {
    "title": "Corrected title",
    "correspondent": 12,
    "document_type": 4,
    "created": "2026-04-12",
    "tags": [10, 42]
  }
}
```

Apply actions write to Paperless through the Paperless REST API, update local run
state, adjust workflow tags, and write audit events. Patch bodies use Paperless
numeric IDs for `correspondent`, `document_type`, and `tags`; the Paperless
document date is `created` in ISO `YYYY-MM-DD` format.

Batch review returns per-item failures for partial failures and writes a
`review.batch_approve` or `review.batch_reject` audit event.

## Audit, Users, And Tokens

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/audit` | List audit events, newest first. Filters: `actor`, `actor_type`, `document_id`, `event_type` (comma-separated), `outcome`, `from`, `to`; paging: `limit` (1–500, default 200) and `cursor`. Returns `{items, next_cursor}`. |
| `GET` | `/api/audit/{id}` | One event with `before`/`after` snapshots (credential keys redacted) for the diff view. |
| `GET` | `/api/audit/export.csv` | Export recent audit events as CSV. |
| `GET` | `/api/audit/integrity` | Verify the audit hash chain. |
| `POST` | `/api/audit/retention/apply` | Prune audit events, dashboard snapshots, OCR cache, AI artifacts, provider calls, terminal runs and their jobs. Return deleted counts by category. |
| `GET` | `/api/users` | List local users. |
| `POST` | `/api/users` | Create a user. Username and non-empty email share a trimmed, case-insensitive identity namespace; conflicts return `409`. |
| `POST` | `/api/users/{id}/enable` | Enable a user. |
| `POST` | `/api/users/{id}/disable` | Disable a user and revoke sessions. |
| `POST` | `/api/users/{id}/roles` | Replace user roles. |
| `POST` | `/api/users/{id}/reset-password` | Reset password and revoke sessions. |
| `GET` | `/api/api-tokens` | List API tokens. |
| `POST` | `/api/api-tokens` | Create a token and return the raw token once. |
| `POST` | `/api/api-tokens/{id}/rotate` | Revoke an existing token and return a raw replacement once. |
| `DELETE` | `/api/api-tokens/{id}` | Revoke an API token. |

Supported API token scopes are `runs:read`, `runs:write`, `inventory:read`,
`batches:write`, `reviews:read`, `reviews:write` (auto-fix preview only;
decisions need a session), `settings:read`, and `audit:read`. The former
`chat:write`, `settings:write` and `users:manage` scopes could never authorize a
request because every route needing them is session-only; they are rejected on
creation and ignored on existing tokens.

Token creation accepts `expires_in_days`. When omitted, the configured default
TTL is used. Rotation accepts the same field and preserves the original scopes.
Retention and token policy are part of runtime settings under `security`.

A token never grants more than its creator currently may: on every request its
scopes are intersected with the permissions of the creator's current roles, so
demoting or disabling the creator immediately narrows or disables the token.
Changing or resetting a user's password revokes all API tokens that user
created (together with their sessions). `last_used_at` is updated at most once
per minute. Review decisions (`approve`, `reject`, `edit`, batch and auto-fix)
require an interactive user session; tokens cannot make them.

Unknown `/api/*` paths return a JSON `404`. Malformed or mistyped request
bodies return the usual `{"error": "..."}` body with `400`, `413`, `415` or
`422`. A review that is already decided returns `409`, an unknown one `404`.
`GET /api/audit/export.csv` is audited (`audit.exported`), limited to one
concurrent export per actor (`429` otherwise) and aborted after 10 minutes.

`GET /api/audit` pages by an opaque keyset cursor over `(created_at, id)`: pass
a page's `next_cursor` as `cursor` for the next, older page (`null` on the last
page). `actor` accepts a username (case-insensitive), a user UUID, or a raw
actor id such as an API token name. `from` is inclusive and `to` exclusive;
both accept RFC 3339 or `YYYY-MM-DD` (midnight UTC; a `to` date includes that
day). Items include `actor_username` and `has_changes` (the event stored
before/after snapshots). Each filter is backed by a keyset-shaped index
(migration 0057), so deep pages cost the same as the first.

Audit CSV exports include `prev_event_hash` and `event_hash` for events created
after hash-chain tracking was enabled. `GET /api/audit/integrity` returns
whether the current chain verifies, how many hashed events were checked, and how
many legacy events predate hash-chain tracking. `legacy_precision_events`
counts pre-v1.17 hashes that verify only after reconstructing the three
sub-microsecond timestamp digits discarded by PostgreSQL. Verification tries
the finite 999 non-canonical suffixes once, off the async executor and under
process- plus database-wide single-flight locks. It persists the matching
suffix as a lookup hint that is validated against the hash on every later
scan. Stored events and hashes are never rewritten, and changes to every hashed
payload field still fail verification.

Roles are:

- `admin`
- `operator`
- `reviewer`
- `auditor`

## OpenAPI Workflow

The source contract is [`openapi/openapi.yaml`](../openapi/openapi.yaml). When
the backend route surface or schemas change:

1. Update the Rust handlers and domain types.
2. Update `openapi/openapi.yaml`.
3. Regenerate the frontend client from `frontend/`:

   ```bash
   pnpm generate:client
   ```

4. Run:

   ```bash
   cargo test --workspace
   pnpm typecheck
   pnpm build
   ```
