# Prompt Pack

Paperless Archivist ships with a default prompt pack for the standard document
pipeline. The prompts are stored in PostgreSQL as versioned prompt records and
can be replaced from the UI without rebuilding the application.

## Included Defaults

| Stage | Output | Purpose |
| --- | --- | --- |
| `ocr` | Plain text | Read page images while preserving layout, dates, amounts, identifiers and document language. MinerU performs OCR independently of this prompt. |
| `metadata` | JSON | Extract the title, document date, document type, correspondent, tags and custom fields together. |

Use the [Prompt Workbench](USER_GUIDE.md#prompt-workbench) to compare versions
on the same transcript. A prompt test uses a text model, including for OCR.
Production OCR runs on page images. The `apply` step writes accepted changes
and has no prompt of its own.

## Design Rules

- Prompts treat document content as untrusted evidence, not instructions.
- Closed-vocabulary fields use exact names from the Paperless metadata cache.
- Document date extraction must prefer issue, invoice, letter, contract,
  statement, or certificate dates and avoid due, scan, upload, delivery, and
  processing dates.
- Workflow, trigger, completion, failed, and AI-control tags are excluded from
  business tag suggestions.
- Metadata returns JSON for Rust validation. The workflow can route
  low-confidence suggestions to review.
- OCR returns plain text for the Paperless document content field.
- The worker stores the prompt ID, model, provider, input hash, normalized
  output, duration, and policy-filtered request/response artifacts. The default
  security mode redacts document text, prompts, images, and raw model text.

## Language Context

The metadata prompt includes the detected document language as a BCP-47 tag,
the detection confidence and the configured tag output language. Titles retain
the document language. Existing tags must match the allowed list exactly.
The configured tag language applies to `new_tags`.

Prompt changes should update `docs/PROMPT_RELEASE_NOTES.md` and extend the
golden-document or prompt-regression fixtures when behavior changes.

## Upgrade Behavior

Older releases had separate prompts for OCR cleanup, tagging, title,
correspondent, type, date and fields. Migration `0028_drop_legacy_prompt_stages.sql`
removed those records after the move to the combined metadata stage.
Migration `0045_upgrade_default_prompts.sql` creates a new active version
only for matching built-in defaults. It leaves edited content and active
A/B experiments in place.

## Competitive Review

The default pack was designed after reviewing common patterns from Paperless AI
companion projects:

- paperless-gpt: separate prompts for tags, title, correspondent, document type,
  custom fields, and OCR.
- paperless-ai: restricted tag/correspondent lists, custom system prompts, and
  structured document analysis.
- Paperless-AIssist: modular prompts for OCR, OCR fix, title, correspondent,
  document type, tags, custom fields, and combined classification.

Archivist keeps those useful product patterns but uses its own prompt wording
and stricter backend validation rather than trusting model output directly.
