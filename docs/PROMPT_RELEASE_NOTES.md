# Prompt Release Notes

Prompt versions are part of the product contract. Every default prompt change
should describe the stage, reason, expected quality impact, and regression
coverage before it is activated in production.

## v1.20.0 - Metadata catalog proposals and activation

The metadata prompt and response schema now follow `tagging.allow_new_tags`
and `metadata.allow_new_correspondents`. An enabled proposal is separate from
an existing catalog match. This lets the model propose a missing name without
inventing an ID. New document types are unsupported.

Migration 0060 resolves duplicate active versions per stage and group using the
last recorded activation, then creation time. It creates a replacement version
only if the active default metadata text still matches a bundled version from
0021, 0026 or 0045. Earlier versions remain available. Check custom prompts and
experiments for instructions that prohibit proposals you want to enable.

Regression cases cover the generated schema, bundled prompt text and activation
across names and groups. Run the regression suite before rollout.

## 2026-05-15 - Quality Baseline

- Added golden-document fixtures for language and issue-date extraction.
- Added prompt regression tests for security wording, language context, strict
  JSON output, and deterministic temperature settings.
- Dashboard quality metrics now surface review acceptance, edits, rejections,
  uncertainty reviews, and provider/model feedback counts.

## Release Checklist

1. Add or update public-safe golden fixtures.
2. Run `cargo test`.
3. Test changed prompts in the Prompt Workbench with representative sample text.
4. Review Dashboard quality metrics after rollout.
5. Keep document content, customer names, private hostnames, and secrets out of
   fixtures and release notes.
