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

English and German are complete UI catalogs. Other world languages are listed
with native names and marked as fallback languages. They keep locale-aware
number/date formatting but use the English UI text until a full translation
catalog is contributed.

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

### MinerU (Vision-Only OCR)

The `mineru` provider kind connects to a MinerU API server (a small FastAPI
service in front of a vision-language OCR model):

- `Base URL` is the MinerU server address without a `/v1` suffix.
- The vision model is fixed to `mineru`; there is no model dropdown or
  `Refresh`/sync button for this kind.
- The text-model picker is hidden. Selecting `mineru` for a text stage
  (metadata, tagging, document type, chat, ...) fails with a clear
  configuration error instead of a model call.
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
   `AI Defaults`, and confirm the effective `Fallback text model` and
   `Fallback vision model` selectors also show the exact M3 ID. Selecting a new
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
   provider and confirm M3 as the effective `Fallback vision model` under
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

The OCR override routes only page images to MinerU while every text consumer
uses M3. The current Settings UI edits the provider's vision default but does
not edit `stage_models`; an administrator reads the current document with
`GET /api/settings`, preserves the other
settings, and sends the added override through `PUT /api/settings` using an
interactive administrator cookie session and its CSRF token. Bearer/API tokens
are rejected for settings updates regardless of scope; see the
[API reference](API_REFERENCE.md#runtime-settings). Selecting a model does not
enable its provider, add an OCR override, or change `workflow.enabled_stages`.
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
3. Wait for the inventory to update.

Sync reads Paperless metadata, tags, correspondents, document types, the
Paperless document date, modified timestamp, custom fields, and document status
through the REST API.

Admins can also use the Paperless maintenance panel:

- `Check consistency` reports documents missing from local inventory, stale
  local inventory rows, and metadata mismatches between Paperless and Archivist.
- `Plan tag reconcile` performs a dry run for completion tags.
- `Apply planned tags` applies the planned full completion tag updates after the
  dry run has been reviewed.

Completion-tag reconcile only adds the full completion tag when all enabled
stage completion tags already exist on the Paperless document.

### Filter, Save And Export The Inventory

`Advanced filters` in `Inventory` also filter by Paperless correspondent and
document type (including "Not set" for documents without one); the names come
from the last metadata sync and are shown under each document title. The active
filters are part of the page URL, so a reload or a shared link keeps them.

- `Save view` stores the current filters under a name. Saved views are private
  to your user account and stored on the server, so they are available after a
  reload and in other browsers. Pick a view to apply it, `Update view` to
  overwrite it with the current filters, or `Delete view` (with confirmation).
  Each user can keep up to 50 views.
- `Export CSV` / `Export JSON` download every document matching the current
  filters (not just the loaded page). Exports need the same permission as the
  inventory itself, are recorded in the audit log (`inventory.exported`, with
  the filters used), and run one at a time per user. In CSV files, cells that
  start with `=`, `+`, `-` or `@` are prefixed with `'` so spreadsheets do not
  execute them.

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

Monthly AI budget: set `Monthly AI cost budget (USD)` and the warning threshold
(default 80 %) in `Settings` > `UI`. The dashboard then shows a notice once the
estimated cost of the current calendar month (UTC) reaches the threshold or the
budget, plus one notification per browser session per level. The estimate uses
the same token prices as the cost panel, so it needs prices on the providers;
without them the notice says the cost cannot be estimated. Document Chat
answers are not part of the recorded usage. The budget is informational:
processing is never paused or throttled.

## Run OCR And Tagging

From the dashboard or inventory:

- queue OCR for all documents missing OCR
- queue tagging for all documents missing tagging
- queue the configured full pipeline
- trigger selected stages for one document

Batch queues honor the workflow include/exclude tag rules configured in
Settings. Direct single-document triggers ignore those batch rules.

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
applies to that one run only; runtime settings are not changed, and the result
always comes back to the review queue, even in full-auto mode.

For high-volume queues, select multiple review items and use `Approve selected`
or `Reject selected`. Batch review reports partial failures without hiding which
items failed.

Auto-Fix shows counts and up to 20 example decisions. The confirmation covers
the entire selection. If the queue changes before confirmation, inspect a
fresh preview. Items with saved edits, conflicts, unresolved catalog names,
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

Settings include custom-field mappings for Paperless custom fields. Use one line
per field:

```text
Field name | enabled | alias one; alias two | instructions
```

Set the second column to `disabled` to exclude a field from AI extraction.
Aliases and instructions help the prompt map business terminology to the exact
Paperless custom field name while keeping the existing settings schema.

## Prompt Workbench

Archivist includes default prompts for:

- OCR and OCR post-processing
- tags
- title
- correspondent
- document type
- document date
- custom fields

The defaults are versioned database records. They are strict by design:
classification prompts use exact Paperless metadata names, OCR prompts return
plain text, and structured stages return JSON for backend validation. See
[Prompt Pack](PROMPTS.md) for details.

Use `Prompts` to inspect, edit, compare, and test prompt content before
activating it:

1. Select the stage in the left pipeline list.
2. Review the active prompt and its version history.
3. Hover or focus the info icon for the stage purpose, expected output, safety
   rules, and examples.
4. Edit the prompt content. Saving creates a new immutable version; it never
   overwrites older versions.
5. Compare the editor content with another version when tuning changes.
6. Provide sample text or a Paperless document ID, optionally pick a provider
   and model (empty uses the stage default), and click `Test Current Editor`.
7. Review raw model output, parsed output, validation errors, warnings,
   provider/model, and duration.
   `Test both versions` in the comparison panel runs the compared version and
   the editor content one after the other with the same input, provider and
   model and lists the parsed fields that differ.
8. Activate the version only after the test result matches your archive rules.

Prompt tests call the configured model provider and write audit events, but they
never apply changes to Paperless.

## Workflow Modes

Archivist has three processing modes:

| Mode | API value | What happens |
| --- | --- | --- |
| Manual trigger + review | `manual_review` | Documents run only when explicitly queued or marked with a trigger tag, and suggestions wait for review. |
| Autopilot selector + review | `auto_select_review` | Archivist automatically queues documents with missing enabled stages, and suggestions wait for review. |
| Full autopilot | `full_auto` | Archivist automatically queues documents and applies validated suggestions to Paperless. |

Full autopilot still validates model output in Rust before applying changes.
Invalid or risky output can fall back to review depending on workflow settings.

The Dashboard includes operational controls for administrators:

- `Pause` stops automatic selector and trigger polling. Manual queue buttons can
  still be used for controlled tests.
- `Dry-run` lets `full_auto` select and process documents, but validated results
  are written to Review instead of Paperless.
- `Hourly limit` and `Daily limit` cap automatic document selection. Empty values
  mean no limit.
- The live status cards show whether the selector, Paperless, or model provider
  is idle, running, paused, limited, retrying, or failing.

Safe rollout pattern:

1. Run several batches in `manual_review` mode.
2. Fix prompts/settings until suggestions are consistently good.
3. Enable a low hourly/daily limit and switch to `auto_select_review`.
4. Watch dashboard failures, Review debug context, and audit events.
5. Enable `full_auto` with `Dry-run` first.
6. Remove dry-run only when the results are stable.

Inventory and Review expose a compact debug context for each document. Use it to
see why the selector did or did not pick a document, which language was detected
for prompt context, which tag output language is configured, and whether a run
is already queued, waiting for review, or blocked by tags.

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
- `archivist-tags`
- `ai-processed`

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
Use `Export CSV` when an auditor needs the recent audit trail outside the UI.

Filter the log by actor (username, user ID or API token name), event type,
document ID, outcome and date range, then `Apply filters`. Filters are kept in
the page URL. The newest 100 matching events are shown; `Load older events`
continues from the last row without re-reading earlier pages, so this stays
fast on large audit tables. Dates are interpreted in UTC; the `To` date
includes that whole day.

Events that recorded a before/after snapshot (for example metadata applied to
Paperless, settings, roles or language detection) have a `Show changes`
button. It opens a field-by-field comparison that lists only fields that were
added, removed or changed, with the raw snapshots below. Credential-like fields
are always shown as `[REDACTED]`.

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
