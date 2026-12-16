# Paperless Archivist User Guide

This guide explains how to use Paperless Archivist after it is installed. It is
written for operators, reviewers, and administrators who need to run a safe
document AI workflow around Paperless-ngx.

For first installation, start with [`INSTALLATION.md`](INSTALLATION.md). For
errors and failure modes, use [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md). For a
complete capability map, use [`FEATURE_REFERENCE.md`](FEATURE_REFERENCE.md).

## What Archivist Does

Paperless Archivist connects to Paperless-ngx through the Paperless REST API and
adds an operated AI workflow:

- synchronize the Paperless document inventory
- run OCR, tagging, title, correspondent, document type, and field jobs
- review AI suggestions before they are applied
- enable autopilot only after validation is trusted
- add completion tags and remove trigger tags after successful work
- ask document questions through Document Chat/RAG
- audit settings, security, review, job, and apply actions

Archivist never writes directly to the Paperless database. Your browser also
never talks directly to Paperless, Ollama, OpenAI, Anthropic, or compatible
providers. The Archivist backend is the policy boundary.

## Roles

| Role | Typical use | Capabilities |
| --- | --- | --- |
| `viewer` | Read-only overview | Dashboard, runs, inventory |
| `reviewer` | Human review | Viewer capabilities, review queue, document chat |
| `operator` | Run processing | Viewer capabilities, queue runs/batches, document chat |
| `auditor` | Compliance review | Audit log, dashboard, runs |
| `admin` | Full administration | All features, users, settings, tokens |

Use named accounts for daily work. Keep the bootstrap admin account as a
break-glass account or replace it with named admin accounts after first setup.

## First Login

1. Open the Archivist URL, for example `http://127.0.0.1:8080`.
2. Log in with the configured bootstrap admin credentials or OIDC.
3. Open `Settings`.
4. Change the bootstrap password or create named admin/operator/reviewer users.
5. Configure Paperless and the model provider before queueing jobs.

The Settings page shows a first-run setup wizard until the core setup is
complete. It guides through admin/SSO, Paperless connection, provider setup,
language settings, workflow mode, and a first test run. Existing configured
installations skip the wizard automatically.

## Interface Language

Archivist detects the browser language on first load and stores the selected UI
language in the browser. You can change it from the login screen, the sidebar,
or `Settings`.

The interface is available in English, German, French, Spanish, Italian, Dutch
and Polish. Other languages in the selector use English text and retain local
number and date formats.

### Theme And Notifications

The sidebar `Theme` selector switches between `System` (follows the operating
system's light/dark setting), `Light` and `Dark`. The choice is stored in the
browser, like the UI language.

Messages appear as notifications in the lower right corner. Several messages
are queued instead of replacing each other; repeats of the same message are
counted (`×3`). Errors stay until you dismiss them; confirmations disappear
after a few seconds (not while the pointer or keyboard focus is on them).

UI language is independent from document language. Document language is detected
from OCR/content for prompt context. The language used for newly generated
Paperless business tags is configured separately as `Tag output language` in
`Settings`.

## Configure Paperless

Open `Settings` and configure:

- `Paperless Base URL`: the URL the Archivist API can reach.
  This must point to Paperless-ngx, not to the Paperless Archivist UI. In
  Docker Compose this is usually `http://paperless:8000`; in Kubernetes use the
  Paperless service DNS name that is reachable from the Archivist API pod.
- `Paperless API token`: a Paperless token for a user with permission to read
  documents and update metadata/tags.
- `Timeout`: how long backend/worker calls may wait for Paperless.
- `Delta sync`: optional. After a successful full sync, use modified-since
  polling with a configurable overlap window so later syncs scan only recently
  changed Paperless documents.
- `Active archive profile`: selects the Paperless archive profile used by the
  API and worker. The default profile uses the normal Paperless URL and token.
- `Allow Paperless-ngx login bridge`: optional. When enabled, users can log in
  with Paperless credentials. Archivist verifies the credentials through the
  Paperless token endpoint, does not store the Paperless password, and creates a
  separate `paperless-*` local account with the viewer role.

Then click `Test` in the Paperless section. The token is stored as an encrypted
secret reference; it is not returned to the frontend after saving.

The test button shows immediate feedback while it is running. After completion,
Settings displays whether the connection worked. If it fails, the result box
explains the likely cause and lists concrete checks such as token permissions,
Base URL, container DNS, proxy settings, and timeout.

## Configure Model Providers

Archivist ships with default provider records:

- `ollama`
- `ollama-cloud`
- `openai`
- `anthropic`
- `openai-compatible`
- `sglang-minimax-m3`
- `mineru`

Commercial providers usually only need an API key. Local Ollama usually needs
installed models. `mineru` targets a self-hosted vision-only OCR server and
ships disabled until it is configured; see MinerU (Vision-Only OCR) below.

### Models by stage

Open **Settings → AI & models → Models by stage** to send page images to one
provider and extract metadata with another. The two cards show the primary
model for each step as you edit. Choosing a provider here leaves the workflow
and the other step unchanged.

1. Configure and enable the providers you want to use. MinerU supports OCR
   only. If it is the global default, explicitly select a text provider
   for metadata before enabling that step.
2. Choose a provider for a step. Picking a named provider keeps that step on
   the chosen provider even if the global default changes later.
3. Leave the model ID blank to follow the displayed default, select a
   suggestion or enter an exact ID. Switching providers clears the previous
   model ID. Check the preview before saving.
4. Choose **Default** to remove that step's custom provider and model.
   Save, then try a representative document in manual review.

For the global provider, the model in **AI Defaults** takes precedence over
the one on the provider card. For other providers the card takes precedence.
The vision crash fallback is only used during recovery. A model suggestion
does not guarantee that the model is installed or available to your account.

### Local Ollama

For local Ollama providers, the model dropdown is loaded from the configured
Ollama `/api/tags` response through the Archivist backend. The dropdown shows:

```text
model name · parameter_size · quantization_level · size in GB
```

Expected behavior:

- installed models are sorted alphabetically
- `Refresh` reloads the installed model list manually
- if Ollama is stopped or times out, Settings shows an inline error and keeps
  the saved value unchanged
- if the saved model is not installed, it remains selected with a warning
- the browser never calls Ollama directly

The info icon next to the local Ollama dropdown shows the current hardware
recommendation profile. The first profile is for NVIDIA GeForce RTX 4060 Ti and
currently recommends:

- Text / LLM: `qwen3:4b-instruct`
- Vision / OCR: `glm-ocr`

### Hosted Providers

For OpenAI, Anthropic, Ollama Cloud, and OpenAI-compatible endpoints:

1. Enter the API key in the provider card.
2. Select text and vision models from the dropdowns.
3. Save settings.
4. Test the provider.

Document text may leave your local network when external providers are enabled.
Only enable them when that matches your data handling policy.

The provider test also shows a running state and a result box. For local Ollama,
common hints include whether the service is reachable and whether the selected
model is installed. For commercial providers, the hints focus on API key,
provider Base URL, model access, and rate limits.

### Editing the model catalog

Open `Model catalog` below the provider cards. Type part of a model ID,
provider name or capability to narrow the list. Multiple words must all
match. The arrows move through 20 entries at a time. When you edit a match
it stays in place until you change the search. `Add model` clears the search
and focuses the new ID. Save your changes in the bar at the bottom.

Each model ID must be unique for its provider kind and capability. The same
ID can appear once for text and once for vision. Case matters. Leading and
trailing spaces are removed. If an ID is missing or duplicated, use
`Check catalog` in the save bar to open the affected row, even if a search
has hidden it. Row numbers refer to the full catalog.

For a local Ollama provider, expand `Tuning` to see the running version and
loaded models. Save connection changes before inspecting this information.

### Reasoning Models And Output Tuning

OpenAI and OpenAI-compatible providers (for example a self-hosted SGLang
server) expose two extra tuning fields per provider:

- `Max output tokens`: sent to the server as `max_tokens`. Reasoning tokens
  count toward this cap on most servers, so give reasoning/thinking models a
  generous budget (for example 8192). Leave it empty to keep the server
  default.
- `Structured output`: `auto` keeps the strict JSON-schema response format
  used today; `json_object` switches to schema-free JSON mode for servers
  whose grammar backend rejects strict schemas; `off` sends no response
  format and relies on prompt instructions only. In `auto` mode, a 400
  response that looks like a rejected schema is retried once automatically
  without the schema.

Reasoning models served through an OpenAI-compatible endpoint may return inline
`<think>...</think>` or MiniMax `<mm:think>...</mm:think>` reasoning blocks.
Archivist removes them before using the response. If a response contains only
reasoning text and no final answer, the request fails with a message pointing
at the server's reasoning-parser and thinking-mode configuration instead of
silently producing empty output.

The worker stages, Prompt Tester, provider connection test, and Document Chat
all use the effective tuning of the provider selected for that request. This
includes reasoning effort, maximum output tokens, structured-output mode when
the request has a schema, text context, and request timeout. Choosing a
different provider or overriding its model in Prompt Tester keeps that
provider's own profile and does not inherit values from the default provider.

For Ollama requests, the worker reads the text or vision context from the
provider handling the stage. A blank override inherits the global Ollama
setting. The worker uses at least 32,768 tokens for text and 16,384 for
vision. Changing the stage provider leaves workflow-wide concurrency and
document limits on the default provider.

### MinerU (Vision-Only OCR)

The `mineru` provider kind connects to a MinerU API server (a small FastAPI
service in front of a vision-language OCR model):

- `Base URL` is the MinerU server address without a `/v1` suffix.
- The vision model is fixed to `mineru`; there is no model dropdown or
  `Refresh`/sync button for this kind.
- The text-model picker is hidden. Metadata extraction and document chat
  require a separate text provider. For a mixed setup, keep a text provider
  as the default and assign MinerU to the OCR step.
- `Test` sends a `GET /docs` request instead of a chat call.
- Token usage and estimated cost are not tracked for this provider; MinerU
  does not return usage data.
- The OCR prompt setting has no effect for this kind, since MinerU ignores
  prompt, temperature, and context-size parameters.

Only enable MinerU in production on a release that includes the safe OCR
layout normalizer. MinerU Markdown can contain HTML tables; Archivist parses
that layout into stable text while preserving empty columns and rejecting
unsafe control characters. A scan that contains layout but no document text is
reported as `OCR produced no text after layout markup normalization`, so it can
be distinguished from a generic minimum-length failure. Pathologically deep or
large markup is rejected as `OCR layout markup exceeded normalization limits`.
MinerU remains opt-in.

<a id="sglang-with-minimax-m3-text-only"></a>

### SGLang With MiniMax M3 (Text and Vision/OCR)

Archivist includes a disabled `sglang-minimax-m3` provider preset for the exact
model `ressl/MiniMax-M3-uncensored-NVFP4`. It uses the existing
`openai_compatible` protocol; there is no separate SGLang provider kind. The
preset offers the exact model independently in its `Text model` and
`Vision model` selectors. It remains disabled until an operator configures and
enables it.

Before enabling it, the SGLang operator must pin a runtime/model pair accepted
by [ADR-014](ARCHITECTURE_DECISIONS.md#adr-014-sglang-minimax-m3-is-a-selectable-multimodal-openai-compatible-provider),
serve the exact model ID through `GET /v1/models`, and launch SGLang with
`--reasoning-parser auto` and `--tool-call-parser auto`. The parser flags are
required for separated `reasoning_content` and standard OpenAI tool calls. A
mutable SGLang development tag is not a production pin.

Configure the preset in `Settings`:

1. Set `Base URL` to the credential-free OpenAI-compatible `/v1` endpoint,
   for example `https://sglang.example.invalid/v1`.
2. Enter the API key in the password field if the endpoint requires one. Save
   it through Settings so Archivist stores an encrypted secret reference;
   never paste a key into exported settings or documentation.
3. Click `Refresh` and confirm the model list contains exactly
   `ressl/MiniMax-M3-uncensored-NVFP4`.
4. Select that exact ID under both `Text model` and `Vision model` if M3 should
   handle both workloads. Either selector may instead use another model served
   by the same endpoint.
5. Keep the preset values `Worker concurrency = 1`, `Max output tokens = 4096`,
   `Structured output = auto`, `Request timeout = 180 seconds`, and reasoning
   unset/off for the conservative default profile.
6. Enable the provider, save, select it as `Default provider` under
   `AI Defaults`, and confirm the effective `Default text model` and
   `Default vision model` selectors also show the exact M3 ID. Selecting a new
   default provider copies its provider defaults into these effective values;
   later edits on the active provider card keep them synchronized. Existing
   persisted settings remain visible until the operator selects a value. Run
   `Test`, then test one Prompt Tester request and one Document Chat request.
   Run the image/OCR live contract and queue one manual OCR job before enabling
   worker automation.

The public-safe settings shape is:

```jsonc
// settings.ai.providers (excerpt)
{ "name": "sglang-minimax-m3", "kind": "openai_compatible",
  "base_url": "https://sglang.example.invalid/v1",
  "default_text_model": "ressl/MiniMax-M3-uncensored-NVFP4",
  "default_vision_model": "ressl/MiniMax-M3-uncensored-NVFP4",
  "secret_id": "secret-reference-created-by-settings",
  "enabled": true,
  "tuning": {
    "worker_concurrency": 1,
    "reasoning_effort": null,
    "max_output_tokens": 4096,
    "structured_output": "auto",
    "request_timeout_seconds": 180
  } }
// settings.ai.default_provider = "sglang-minimax-m3"
```

Archivist maps its effective reasoning setting to the M3 chat template on
every request:

| Archivist setting | M3 `thinking_mode` |
| --- | --- |
| unset or `off` | `disabled` |
| `low` | `adaptive` |
| `medium` or `high` | `enabled` |

`max_output_tokens` is the total cap for reasoning plus the final answer. In
`auto` structured-output mode, schema consumers first send strict JSON Schema;
a schema-related HTTP 400 gets one bounded retry without `response_format`.
Schema-free consumers, including Document Chat, do not acquire a schema merely
because the provider uses `auto`. Prompt Tester, provider test, Document Chat,
and worker text stages all use the selected provider's effective tuning and
timeout.

There are two ways to choose M3 for OCR:

1. Select M3 as the `Vision model` on the default `sglang-minimax-m3`
   provider and confirm M3 as the effective `Default vision model` under
   `AI Defaults`. OCR uses that global effective value when no OCR-stage
   override exists.
2. Keep another global default and add an explicit OCR stage override that
   names `sglang-minimax-m3` and the exact M3 model.

The second settings shape is:

```jsonc
// settings.ai.default_provider may name another enabled provider
// settings.ai.stage_models = [
//   { "stage": "ocr", "provider": "sglang-minimax-m3",
//     "model": "ressl/MiniMax-M3-uncensored-NVFP4" }
// ]
```

Alternatively, keep M3 for text and route OCR to MinerU or Ollama. A common
split is:

```jsonc
{ "name": "mineru", "kind": "mineru",
  "base_url": "https://mineru.example.invalid",
  "default_vision_model": "mineru" }
// settings.ai.default_provider = "sglang-minimax-m3"
// settings.ai.stage_models = [{ "stage": "ocr", "provider": "mineru", "model": "mineru" }]
```

To configure this split under [Models by stage](#models-by-stage), choose
`mineru` for OCR and leave metadata on **Default**. This routes page images
to MinerU and keeps metadata on M3. The [API reference](API_REFERENCE.md#runtime-settings)
describes the equivalent `ai.stage_models` update. Changing a model on a
provider card leaves any explicit stage assignment in place.
Keep manual review or dry-run enabled until representative archive pages have
passed quality and latency checks. The OCR prompt tester remains a text wrapper
around sample OCR text; use a queued OCR job or the live OCR contract to test
actual image input. See the
[operations runbook](OPERATIONS.md#sglangminimax-m3-operations) for live
validation, NetworkPolicy, capacity, and symptom-specific troubleshooting.

A PDF must fit within the effective OCR page limit. The worker checks the
total with `pdfinfo` and requires a complete render before replacing any text.
For an over-limit PDF, increase the applicable page limit and retry OCR.

## Sync Inventory

The inventory is Archivist's local view of Paperless documents and stage status.
Run sync before processing:

1. Open `Dashboard`.
2. Click `Sync`.
3. Check the document and catalog counts when the sync finishes. In delta
   mode the document count covers the current sync window.

Sync reads Paperless metadata, tags, correspondents, document types, the
Paperless document date, modified timestamp, custom fields, and document status
through the REST API.

If the dashboard warns that custom fields could not be refreshed, Archivist
keeps the previous list. Check the Paperless connection and permissions
before editing field mappings, then run `Sync` again. After a successful
refresh, renamed or deleted catalog entries no longer appear under their
old names in the selection lists.

Renaming a tag can cause a full refresh even with delta sync enabled.
This lets inventory searches find documents under the new tag name
without having to edit each document in Paperless.

After an approval or an automatic change, Archivist also updates the inventory
from the confirmed Paperless response. Reload the inventory to see the result.
If the response lacks a usable modification time or contains a tag that the
local catalog does not know yet, run `Sync` to refresh the catalog and document
together.

Admins can also use the Paperless maintenance panel:

- `Check consistency` reports documents missing from local inventory, stale
  local inventory rows, and metadata mismatches between Paperless and Archivist.
- `Plan tag reconcile` performs a dry run for completion tags.
- `Apply planned tags` applies the planned full completion tag updates after the
  dry run has been reviewed.

Reconciliation adds a missing full completion tag if Paperless already has
all enabled stage tags or if every enabled stage has a final local status
(`succeeded`, `skipped`, `not_needed` or `rejected`). The global marker alone
does not turn a rejected suggestion into a success. A later successful run or
a completion tag for that particular stage can update its status. A pending
review still needs a decision.

### Filter, Save And Export The Inventory

Use `Advanced filters` to filter by rejected OCR or metadata suggestions.
To see work in progress, choose `Running` under `Run status`.

Enter a document ID, title or filename and press `Enter` or choose `Search`.
A number on its own looks up the exact Paperless ID. Until you apply the
search, the current results stay visible. Press `Esc` or choose `Cancel` to
return to them. Apply or cancel the search before exporting, saving a view
or acting on the selection.

`Advanced filters` in `Inventory` also filter by Paperless correspondent and
document type. Choose `Not set` for documents without one. The names come
from the last metadata sync and appear below each title. The URL keeps the
applied filters when you reload, share a link or use Back and Forward.
Filters without a shortcut appear below the search controls. Choose the
cross on a filter to remove it and keep the others.

- `Load more` continues below the last document ID and keeps your selection.
  If a sync changes the number of matches while you browse, the inventory
  shows a notice. `Reload` starts again at the newest IDs and clears the selection.
- `Save view` stores the current filters under a name. Saved views are private
  to your user account and stored on the server, so they are available after a
  reload and in other browsers. Pick a view to apply it. After changing the
  filters, choose `Restore view` to return to the saved filters or `Update view`
  to store your changes. `Delete view` asks for confirmation.
  Each user can keep up to 50 views.
- `Export CSV` / `Export JSON` download every document matching the current
  filters (not just the loaded page). Exports need the same permission as the
  inventory itself, are recorded in the audit log (`inventory.exported`, with
  the filters used), and run one at a time per user. In CSV files, cells that
  start with `=`, `+`, `-` or `@` are prefixed with `'` so spreadsheets do not
  execute them.

### Diagnose A Metadata Decision

In `Inventory`, open `Diagnose metadata` on the document. The drawer separates
the current inventory snapshot from the most recent metadata run. Check the
card for the field you care about. A warning about the source date, for
example, belongs on the document date card.

- `Needs review` includes approved or edited proposals that still await a write.
- `Applied` shows the value recorded in the write when available. A reviewer
  or a conversion to the Paperless field type may have changed the proposal.
- Names come from the local catalog. An unresolved ID remains visible as
  `#123`. Refresh the catalog if you expect a name there.
- Expand `Raw LLM suggestion` to compare the model output. When the text
  scrolls, press `Tab` from the summary to read it with the arrow keys.

## Dashboard

Use the dashboard to understand operational state:

- total documents
- complete documents
- open OCR/tagging/title/correspondent/document type/document date/field backlog
- failed jobs
- running jobs
- review load
- throughput and backlog charts
- job, run, and review status charts

Use the range selector to inspect recent or long-term trends. Backlog history
starts when dashboard snapshots are first recorded; older history is not
reconstructed.

The live processing panel shows currently running jobs, recent model calls, and
recent retries or failures. `Retry Scheduled` means the worker already captured
the error and will try the job again after backoff; it is not the same as a hard
failed job.

The provider usage table shows provider/model/stage request counts, average and
P95 latency, token totals when the provider returns usage data, and estimated
cost when per-provider token pricing is configured in Settings.

When a job is waiting on a previous step, check what the alert says before
acting. `Open reviews` takes you to the proposals awaiting a decision.
`Retry failed steps` requeues failed predecessors and leaves provider
cooldowns and scheduled retries in place. Pending reviews still need a decision.

The recovery panel counts all eligible jobs and runs, even when the API
returns only a sample. Each action rechecks eligibility when it runs. Use
`Recover runs` for runs with no active jobs. Runs with all jobs successful
are completed and the others are marked failed. `Lift cooldowns` clears all
provider cooldowns and also releases all scheduled retries immediately.
`Release scheduled jobs` makes delayed jobs eligible now without lifting
provider cooldowns. Both actions ask for confirmation.

### Usage and monthly AI budget

Use `Statistics` to compare requests, input and output tokens, latency and
cost by provider, model or stage. Rolling presets end at the current instant.
Choosing dates includes both days in UTC. Average latency uses the calls
that reported a duration.

Enter both token prices in USD per million tokens for each provider. The
price and budget fields accept a decimal point or comma. Omit thousands
separators. Enter `0` for a free rate. A blank rate leaves the provider's calls out of the
estimate. Statistics shows how many calls were excluded. Changing prices
also changes estimates for earlier usage. Document Chat answers are outside
the recorded usage.

Set `Monthly AI cost budget (USD)` and the warning threshold (default 80 %)
in `Settings` > `UI`. Leave the budget blank to turn off alerts.
The dashboard shows a notice once estimated costs in
the current calendar month (UTC) reach the threshold or budget, plus one
notification per browser session per level. It flags calls without prices
and stays quiet if there have been no calls this month. Processing continues
even when the budget is exceeded.

## Run OCR And Metadata

Choose **Workflow steps** in **Settings → Workflow**. Both steps are enabled
by default. OCR reads document text. Metadata uses that text to suggest a
title, tags, correspondent, document type, date and configured fields.
For an archive that already has good text, enable only **Metadata**.

| Action | Which documents it selects | Steps it runs |
| --- | --- | --- |
| Queue missing OCR | Documents missing OCR that match the workflow tag rules | OCR, even if disabled for automatic processing |
| Queue the full pipeline | Documents with unfinished work that match the workflow tag rules | Enabled steps |
| Retry failed documents | Documents with a failure in an enabled step and no active run | Enabled steps |
| Re-run a selection in Inventory | The selected IDs, regardless of tag rules | Enabled steps |
| Run one document in Inventory | The chosen ID, regardless of tag rules | The chosen action. Manual OCR remains available even if disabled in Settings. |

These actions use the current processing mode. Check **Dry-run** before
starting a batch if you want to inspect the results before applying them.
Reusing an active run keeps its original steps.

**Check the count in the confirmation dialog.** Operator tools count matching
documents using the current inventory. A document with text but no metadata
can still qualify for the full pipeline, even if it has been processed before.
The count can change as a sync finishes or another operator starts work.
If it is zero or the preview fails, retry the preview before queueing.

If someone saves new settings while you are deciding, the outdated request
does not start work. Open the dashboard action again to see the latest scope.
In Inventory, reload the list and reselect your documents. This also applies
if settings change between pages or while a single row refreshes.

Jobs are stored in PostgreSQL and processed by the worker. They are designed to
be resumable and idempotent. If a worker restarts, another worker can pick up
expired leases.

## Review Flow

In `manual_review` and `auto_select_review` modes, AI suggestions are not
applied automatically.

1. Open `Review`.
2. Inspect the suggested patch. Standard metadata review items show current
   value, suggested value, confidence, evidence, and warnings.
3. Approve, reject, or edit the suggestion. For correspondent and document type
   reviews, pick a different existing value by name in the searchable select
   (type to filter, arrow keys and Enter to choose, `None` to clear); the list
   comes from the last Paperless metadata sync. For document date reviews, edit
   the ISO date directly.
4. Approved changes are applied through the Paperless REST API.
5. The action writes an audit event.

The queue opens with the 100 most recent suggestions. Use `Older` and `Newer`
to move through the entire queue. On the first page, `Load more` expands the
page up to 500 items. A link to a pending review opens the page containing it.

After editing a field, choose `Apply edited` to submit your correction or
`Reset edits` to restore the suggestion. The `a` and `r` shortcuts are disabled
on edited cards. Use `Go to unsaved edits` to find unfinished corrections
before changing pages. Drafts stay in this tab until you apply or discard them.

The card lists proposed tags, custom field values and document text. When a
name is missing from the last sync, the card shows the Paperless ID. Check
the separate section for new tags and correspondents before approving.
Archivist can create these entries if the corresponding setting is enabled
when you apply the change. Open `Raw patch` to see the exact stored proposal.

Each card shows a thumbnail of the document. Click it to open the full preview
(archive PDF or image) in a new tab. Archivist fetches both from Paperless on
the server side, so reviewers do not need Paperless access or a direct network
path to it; previews larger than 32 MiB are not proxied.

Keyboard triage (press `?` or use `Keyboard shortcuts` for the overlay):

| Key | Action |
| --- | --- |
| `j` / `k` | Next / previous review card |
| `a` | Approve the current card |
| `r` | Reject the current card |
| `e` | Move focus into the current card's edit field |
| `?` | Show the shortcut help |

Shortcuts are ignored while focus is in a text field, select or dialog and
when Ctrl, Alt or Cmd is held.

`Retry with…` (metadata reviews) rejects the suggestion, together with the
run's other still-pending suggestions for that document, and queues a new
metadata run with a chosen provider, model and prompt version. The choice
applies to that one run only. The result comes back to the review queue,
even in full-auto mode. The run observes the selected provider's cooldown.

If metadata processing is disabled, your suggestions stay in the queue.
If the current provider cannot process text, choose an enabled text provider.
Changing providers clears a typed model name. Leave it blank to use the
model shown for the new provider.

For high-volume queues, select multiple review items and use `Approve selected`
or `Reject selected`. Batch review reports partial failures without hiding which
items failed.

Auto-Fix covers the entire current page, including unchecked cards. The
preview shows how many suggestions would be applied, rejected or skipped.
New arrivals stay out of that preview. If a previewed item changes, inspect
a fresh preview. Items with saved edits, conflicts, unresolved catalog names,
new catalog proposals or model disagreements need an individual decision.

For a document with several suggestions, approving one can change that field
immediately. Completion tags and removal of trigger tags wait until the stage
has finished. The worker retries pending tag updates separately.

Use review mode while tuning prompts, models, confidence thresholds, and tag
rules.

## Standard Paperless Metadata

Archivist processes the normal Paperless fields separately from custom fields:

- `correspondent`: selected from synced Paperless correspondents.
- `document_type`: selected from synced Paperless document types.
- `document_date`: written to the Paperless `created` field as `YYYY-MM-DD`.

Existing non-empty values are protected by default. Admins can enable overwrite
for correspondent, document type, and document date independently in Settings.
The metadata confidence threshold controls correspondent/type suggestions; the
date confidence threshold controls document date extraction. Creation/proposal
toggles are conservative defaults for future controlled creation workflows and
should remain off unless the team has a review process for new Paperless values.

## Custom Field Mappings

In `Settings`, open `Documents` and then `Custom fields`. Search for a
synchronized Paperless field by name or ID and select it to add a mapping.
Fields already mapped or included in a valid paste are hidden from the
picker. You can also use `Add a mapping` to enter a name manually.

Expand a field to add alternative labels as aliases and enter extraction
instructions. The individual controls support names with `|`, aliases with
`;` and instructions spanning several lines. If a name does not match the
last complete list, check the spelling and spaces. You can still save the
rule for a field that will be created later.

For example, for the Paperless field `Invoice number`, add `Rechnungsnummer`
as an alias and enter `Keep leading zeroes.` The worker and the prompt test
include these hints for enabled fields in the synced catalog. The model must
return the Paperless name. An alias does not create another field.

Clear `Allow AI extraction` to exclude the field. Removing its mapping restores
the default behavior, which allows extraction.

To add several simple mappings, paste one new field per line. Use the literal
word `enabled` or `disabled` in the second column.

```text
Field name | enabled | alias one; alias two | instructions
```

Add the mappings to the draft or save directly. A duplicate field name or
an invalid line keeps the entire paste available for correction.

## Prompt Workbench

**Prompts** keeps a separate version history for each of the two model steps.
OCR returns plain text. Metadata extracts the title, correspondent, document
type, date, tags and custom fields in a single JSON response. Archivist checks
the response against your configuration and Paperless catalogue. See the
[Prompt Pack](PROMPTS.md) for details.

1. Choose **OCR** or **Metadata** at the top of the page.
2. Review the active prompt and its version history.
3. Hover or focus the info icon for the stage purpose, expected output, safety
   rules, and examples.
4. Edit the prompt. Under **Compare against**, choose a previous version.
   **Changes** highlights removed and added lines. Use **Full texts** to
   inspect the complete prompts.
5. Paste a sample or enter a Paperless document ID. Pasted text takes
   precedence. Clear it to test the existing document transcript.
6. Check the provider and model, then choose **Test Current Editor**.
   A metadata test uses the enabled stage's text model by default. An OCR
   test uses a text model with a sample transcript. To evaluate image
   recognition, run a representative scan through manual review.
7. Choose **Test both versions** to compare the parsed fields. Each result
   includes the provider, model and duration. Expand the parsed or raw
   response to investigate warnings or validation errors. If the model
   input or configuration changes between calls, restart the comparison.
8. Saving creates a new version. Clear **Activate after save** to keep the
   current version active while you evaluate the draft. This choice stays
   off when you continue editing the newly saved version. **Activate
   Selected** activates the stored version. Any unsaved edits remain in
   the editor.

The workbench uses up to 20,000 characters of the sample for preparation.
The model receives the first 12,000 characters for OCR or 16,000 for metadata.
The result indicates when the excerpt is shorter than the sample. A comparison
can make two billable calls. Tests write audit events and leave Paperless
unchanged.

## Workflow Modes

Archivist has three processing modes:

| Mode | API value | What happens |
| --- | --- | --- |
| Manual trigger + review | `manual_review` | Documents run only when explicitly queued or marked with a trigger tag, and suggestions wait for review. |
| Autopilot selector + review | `auto_select_review` | Archivist automatically queues documents with missing enabled stages, and suggestions wait for review. |
| Full autopilot | `full_auto` | Archivist automatically queues documents and applies validated suggestions to Paperless. |

Full autopilot still validates model output in Rust before applying changes.
Invalid or risky output can fall back to review depending on workflow settings.

Automatic selection and Paperless triggers use the enabled workflow steps.
Full autopilot leaves suggestions for disabled steps in Review. If you turn
off both steps, automatic selection and automatic pickup of pending reviews
stop. Manual review decisions and explicit OCR requests remain available.
Re-enabling a step can make its older suggestions eligible again. The
confirmation dialog previews your proposed selection before you save.

**Check the existing queue before switching.** Full autopilot can also apply
eligible suggestions already in Review, including ones from manual processing
and earlier dry runs. Reject unwanted suggestions first. The confirmation
dialog shows the number of eligible suggestions and the number of distinct
documents in the active archive. Two suggestions for one invoice count as
two suggestions and one document. The separate backlog estimate on the
Dashboard concerns unfinished documents, not pending approvals.

The numbers are a snapshot. The worker rechecks each proposal before applying
it. If you change archives in the same edit, the dialog omits the previous
archive's counts. Save the connection in review mode first to inspect the
new archive before enabling automatic writes.

The Dashboard includes operational controls for administrators:

- `Pause` stops automatic selection, trigger polling and automatic pickup of
  pending reviews. Already queued jobs and manually queued runs can continue
  and can still write to Paperless.
- `Dry-run` lets `full_auto` select and process documents, but validated results
  go to Review. Switching to a review mode or enabling dry-run while a model
  is working also sends its unsent proposal to Review. A Paperless request
  already dispatched can still complete. Explicit approvals remain available.
- `Hourly limit` and `Daily limit` cap automatic document selection. Set each
  global limit to a whole number from 1 to 100,000 or clear it to remove the
  global cap. A limit under the **default** provider's tuning takes precedence,
  even when a different provider handles OCR or metadata. A provider limit
  of zero stops automatic selection. Check the effective limits on the Dashboard.
- The live status cards show whether the selector, Paperless, or model provider
  is idle, running, paused, limited, retrying, or failing.

Safe rollout pattern:

1. Run several batches in `manual_review` mode.
2. Fix prompts/settings until suggestions are consistently good.
3. Enable a low hourly/daily limit and switch to `auto_select_review`.
4. Watch dashboard failures, Review debug context, and audit events.
5. Enable `full_auto` with `Dry-run` first.
6. Remove dry-run only when the results are stable.

Expand the line below a document in Inventory or Review to see the processing
mode, languages, active run and first open step. The step comes from the
enabled workflow, completion tags and local status. For example, disabling
OCR can move Metadata to the front without a new Paperless sync. The summary
in Inventory also indicates pauses, tag exclusions and pending reviews.
An open step alone does not guarantee immediate selection. Provider limits,
retry delays and other work in progress can still affect scheduling.

## Language And Tag Output

Archivist detects the document language from OCR or existing Paperless content
and stores the result as a BCP-47 language tag with confidence. The inventory
table shows the current language decision so low-confidence or mixed-language
documents are visible during review/debug work.

In `Settings` -> `Workflow`, `Tag output language` controls the language used
for newly generated business tags. The selector uses standard ISO language tags
and browser-native language names. Existing Paperless tags are not translated or
renamed automatically; the model must return existing allowed tags exactly as
listed.

## Completion And Trigger Tags

Archivist uses workflow tags to coordinate with Paperless:

- trigger tags mark work that should run
- completion tags mark successful stages
- trigger tags are removed after the corresponding successful completion
- trigger tags are also removed when a stage ends without changing the
  document (all fields skipped, omitted or invalid); a permanently failed run
  removes every trigger tag and adds `ai-failed` plus the stage marker
  (`ai-failed-ocr` or `ai-failed-tagging`)
- a trigger tag that is still present after a finished run (dry-run, rejected
  review) does not queue the document again until the document changes in
  Paperless, for example by removing and re-adding the trigger tag

Default completion tags include:

- `archivist-ocr`
- `archivist-metadata` (the older `archivist-tags` is also recognized)
- `ai-processed`

With both stages enabled, approving OCR alone adds `archivist-ocr` and leaves
metadata open. The full marker `ai-processed` is added when the last remaining
stage is applied. Until then a request for the whole workflow (`ai-process`)
stays on the document. An existing `ai-processed` tag still counts as complete.

Paperless trigger tags use the enabled workflow stages. For example, if
only metadata is enabled, `ai-process` requests metadata without downloading
the original for OCR. A separate `ai-ocr` tag can trigger OCR when the
stage is enabled again, even if the document has not been edited. You
can still explicitly request OCR for a single document.

Workflow tag names are configurable in `Settings`.

## Tag Strategies And New Objects

`tagging.old_tag_strategy` decides what happens to a document's existing tags
when a validated tag suggestion is applied:

| Strategy | Result |
| --- | --- |
| `keep_existing` (default) | Existing tags stay; suggested tags are added. |
| `replace_ai_managed` | Tags that Archivist added in earlier applies are replaced by the new suggestion; tags you added yourself stay. |
| `remove_all_business` | All business tags are replaced by the suggestion. |

No strategy ever removes workflow tags (trigger, completion, failure markers)
or tags listed in the workflow include/exclude rules. A tag suggestion that
failed validation (for example low confidence) always goes to review, never
removes tags on approval, and is never applied by the full-auto review drain.

New tags (`tagging.allow_new_tags`) and new correspondents
(`metadata.allow_new_correspondents`) are only created in Paperless when a
suggestion is applied: immediately for a validated suggestion in `full_auto`,
otherwise when the review is approved. Review items and dry-run never create
Paperless objects. At most 5 new tags per document are created, names longer
than 128 characters are dropped, and workflow tag names are never accepted.

## Document Chat/RAG

Document Chat lets reviewers, operators, and admins ask questions against
retrieved Paperless document content.

1. Open `Chat`.
2. Create a chat session.
3. Ask a question.
4. Optionally restrict retrieval to specific Paperless document IDs.
5. Review citations in the answer, for example `[doc:123]`.

The answer is written into the transcript while the model generates it. It is
formatted as Markdown (lists, emphasis, code, links to `http(s)` URLs); HTML in
an answer is shown as text, never executed. Citations such as `[doc:123]` and
the listed sources link to the document in Paperless (the `Public URL` from
the Paperless settings, else the base URL); the browser only opens the link,
it never fetches from Paperless itself. The answer is stored even if you leave
the page while it is being written.

Use the pencil and trash icons next to a session to rename or delete it.
Deleting removes the session with all its messages after a confirmation.

From `Inventory`, select up to 50 documents and choose `Ask in chat` to start a
new chat that is limited to those documents.

Use 3–4,000 characters per question. Each conversation keeps its own draft
and document IDs while this page is open. Switch back to the conversation
marked `Draft` to continue typing. Clear the ID field to search the inventory.
Drafts stay in memory and are lost when you leave the page or reload the tab.

If sending fails while you are writing a follow-up, `Use draft` swaps the
two questions together with their document IDs. If only the transcript
failed to reload, `Retry` fetches the conversation again without sending
another question. Focus the transcript with Tab to scroll with the keyboard.

Archivist indexes a new OCR result for chat and duplicate detection once
Paperless confirms the write. If you edit the text in Review, the index uses
the accepted version. Pending or rejected suggestions leave the previous
index entry unchanged.

Archivist retrieves candidate documents from the local inventory, fetches
document content through Paperless REST, builds bounded snippets, and sends only
those snippets to the configured default text provider.

Current retrieval is metadata/content based. Embedding-backed retrieval is a
future improvement.

## Users, Sessions, And API Tokens

Admins can manage:

- users and roles
- local passwords
- browser sessions
- scoped API tokens

API tokens are intended for automation. They are stored hashed and only shown
once at creation time. Security-sensitive operations such as settings changes
and model discovery require an interactive browser session.

## Notifications

Admins can configure webhook notifications in Settings:

- enable or disable delivery
- store the webhook URL as an encrypted secret
- set the review queue threshold
- set the repeated failure threshold
- set the cooldown window
- send a safe test payload

Worker-generated notifications cover review backlog, repeated recent processing
failures, and paused full autopilot. Payloads contain safe aggregate metadata
only, not document content, prompts, raw model output, API keys, or webhook URLs.

## Audit Log

Use `Audit` to inspect important actions:

- login/security changes
- settings changes
- prompt activation
- job and batch operations
- review decisions
- Paperless apply operations
- document chat events

Secrets are redacted before they are stored in audit metadata.

Filter by actor (username, user ID or API token name), actor type, event type,
document ID, outcome and date range. `Apply filters` saves the selection in
the page URL. The table shows the newest 100 matches. `Load older events`
continues from the last row. Times are shown in UTC and the `To` date
includes the entire UTC day.

Use `Export filtered CSV` to download **all matching pages**, including rows
you have not loaded. Apply or cancel pending edits first. The export uses
the current log, so new matches since the page loaded may be included.
Clear all filters to export the full history still held by Archivist.
Each export adds an audit event. A filtered export excludes its own event.

Events that recorded a before/after snapshot (for example metadata applied to
Paperless, settings, roles or language detection) have a `Show changes`
button. It opens a field-by-field comparison that lists only fields that were
added, removed or changed, with the raw snapshots below. Credential-like fields
are always shown as `[REDACTED]`.

### Preview retention

With permission to manage settings, select `Preview retention` to see the
configured time windows and estimated deletions by category. **The cleanup
applies to all Archivist records regardless of the current log filters.**
The preview does not change data. It counts only the expired prefix of the
audit chain and includes jobs, AI artifacts and usage records belonging to
expired terminal runs, even if those records are newer.

`Cancel` leaves the data alone. `Delete records` permanently removes eligible
records using the preview time as the age cutoff reference. This does not
delete documents from Paperless. If settings have changed, review a fresh
preview. Concurrent processing may change the final counts. Archivist shows
the actual totals after cleanup.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Paperless test fails | Base URL, token permissions, network path from Archivist API to Paperless |
| Ollama models do not load | Ollama service status, provider base URL, timeout, API key if using a protected endpoint |
| Saved model says not installed | Pull/install the model in Ollama or select one of the installed dropdown entries |
| Jobs stay queued | Worker process, database connectivity, worker logs |
| Jobs fail repeatedly | Provider test, Paperless token permissions, document file type, prompt output shape |
| Review queue grows | Switch batches to smaller scope, add reviewers, improve prompts/confidence settings |
| Autopilot is too aggressive | Return to `manual_review` or `auto_select_review` and tighten validation/confidence thresholds |
| Chat has weak answers | Sync inventory, narrow to document IDs, improve document OCR quality, check default text model |

## Operating Principles

- Start in review mode.
- Keep Paperless as the source of truth.
- Do not bypass the Paperless REST API.
- Prefer local models for private archives.
- Treat external model providers as data processors.
- Keep prompts, settings, and audit events under change control.
