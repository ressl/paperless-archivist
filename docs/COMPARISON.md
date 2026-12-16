# Choosing an AI tool for Paperless-ngx

[Feature matrix](../README.md#compare-paperless-tools) · [Installation](INSTALLATION.md) · [Workflow modes](USER_GUIDE.md#workflow-modes)

Start with the task that takes the most time in your archive. Reading a poor scan,
approving changes across a backlog and answering questions about documents
call for different tools.

## When Paperless-ngx is enough

If you already run **Paperless-ngx v3.6.0**, try its [built-in AI features](https://github.com/paperless-ngx/paperless-ngx/blob/v3.6.0/docs/usage.md#ai-features)
first. It supports optional metadata suggestions, chat about one or more documents
and similar-document retrieval. Its [workflows](https://github.com/paperless-ngx/paperless-ngx/blob/v3.6.0/docs/usage.md#workflows)
can apply selected suggestions automatically. This keeps the workflow in one
application if you already have a suitable model backend.

## When to add Paperless Archivist

Consider **Archivist [v1.22.0](https://github.com/ressl/paperless-archivist/releases/tag/v1.22.0)**
when you want to control **which documents get processed** separately from
**which changes get written**. For example, a team clearing a year's worth
of invoices can work in three passes.

1. **Try one supplier.** Run OCR and metadata extraction on a few invoices.
   [Check the proposed dates](USER_GUIDE.md#review-flow) against the originals.
   Compare [prompt versions](USER_GUIDE.md#prompt-workbench) if the model keeps
   picking the payment deadline.
2. **Queue the backlog.** Let the selector find missing work and keep approval
   with the team. Set hourly and daily limits. [Dry-run](USER_GUIDE.md#workflow-modes)
   routes proposed changes to review even in full autopilot.
3. **Check the results.** Filter the [audit log](USER_GUIDE.md#audit-log) by
   document, actor or outcome. Inspect recorded changes, export CSV and
   [verify the audit hash chain](API_REFERENCE.md#audit-users-and-tokens).

The trade-off is another application to operate. Archivist needs Paperless-ngx,
its own PostgreSQL database, an API and a worker. The standard
[Compose stack](../deploy/compose/README.md) includes the last three.
[Document chat](API_REFERENCE.md#document-chat) retrieves inventory matches
and Paperless text snippets. It cites documents and does not build a vector index.

## Other companions worth considering

### paperless-gpt · v0.31.0

**For producing searchable PDFs.** [paperless-gpt](https://github.com/icereed/paperless-gpt/blob/v0.31.0/README.md#key-highlights)
supports a selectable text layer, multiple [OCR engines](https://github.com/icereed/paperless-gpt/blob/v0.31.0/README.md#ocr-providers)
including Docling, editable suggestions and ad hoc analysis of selected documents.
Its [tag-based workflows](https://github.com/icereed/paperless-gpt/blob/v0.31.0/docs/workflows.md)
let invoices and contracts use different prompts and steps. Its
[preview API](https://github.com/icereed/paperless-gpt/blob/v0.31.0/docs/workflows.md#api)
can run a workflow against one document without applying the changes.

### Paperless-AI · v4.9.4

**For searching by meaning or connecting an MCP client.** [Paperless-AI](https://github.com/clusterzx/paperless-ai/blob/v4.9.4/README.md)
supports manual review, undo and [PaddleOCR or vision models](https://github.com/clusterzx/paperless-ai/blob/v4.9.4/docs/guide/ocr.md).
A [workflow test](https://github.com/clusterzx/paperless-ai/blob/v4.9.4/docs/standalone/workflows.md#10-ui)
shows proposed changes for a selected document.
[Ask your archive](https://github.com/clusterzx/paperless-ai/blob/v4.9.4/docs/guide/ask-your-archive.md)
combines keyword and vector search with cited answers. Its
[MCP server](https://github.com/clusterzx/paperless-ai/blob/v4.9.4/docs/guide/mcp.md)
exposes document tools to compatible assistants.

### Paperless-AIssist · v0.14.4

**For picking individual steps with tags.** [Paperless-AIssist](https://github.com/nyxtron/paperless-aissist/blob/v0.14.4/README.md#features)
lets a document's tags select OCR, titles or custom fields. You can preview
processing, ask about a document or use [decision mode](https://github.com/nyxtron/paperless-aissist/blob/v0.14.4/README.md#decision-mode)
to flag uncertain classifications. It also offers an
[optional MCP server](https://github.com/nyxtron/paperless-aissist/blob/v0.14.4/README.md#mcp-model-context-protocol).

### Taan Mind · v1.0.31

**For conversations about selected documents.** [Taan Mind](https://github.com/zademy/taan-mind/blob/v1.0.31/README.md#features)
combines Ollama and MuPDF for OCR, document context for chat, shareable
read-only conversations and document dashboards. The [product tour](https://taan-mind.com/)
shows the document preview and metadata editor.

## How to read the comparison

We checked the other projects' documentation on 13 December 2026 and
updated the Archivist entry for v1.22.0 on 16 December 2026. The table
lists documented capabilities for those releases. We did not benchmark the
projects or test other projects' installations.

- **Review tools** describes the interaction each project documents. A preview
  shows a proposed result. An editable queue holds suggestions for later decisions.
- **Dry run or preview** describes how to see proposed changes before applying
  them. Archivist can run its automatic selector across a backlog and put the
  results in the same queue reviewers use for manual runs.
- **Audit chain verification** means an operator can check linked hashes of
  recorded events. Ordinary activity logs do not establish that capability.
- **MCP server** means a built-in Model Context Protocol endpoint. Archivist
  offers a [REST API with OpenAPI](../openapi/openapi.yaml) for integrations.
- **—** means the sources did not establish that particular capability.
  [Suggest a correction](https://github.com/ressl/paperless-archivist/issues)
  with a release and a link to the relevant documentation.
