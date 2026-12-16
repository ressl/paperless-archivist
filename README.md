# Paperless Archivist

[![Latest release](https://img.shields.io/github/v/release/ressl/paperless-archivist?color=087e72&label=release)](https://github.com/ressl/paperless-archivist/releases/latest)
[![CI](https://github.com/ressl/paperless-archivist/actions/workflows/ci.yml/badge.svg)](https://github.com/ressl/paperless-archivist/actions/workflows/ci.yml)
[![Rust](https://img.shields.io/badge/Rust-b35421?logo=rust)](Cargo.toml)
[![License AGPL-3.0-or-later](https://img.shields.io/badge/AGPL--3.0%2B-3165a5)](LICENSE)

**Let AI sort your [Paperless-ngx](https://github.com/paperless-ngx/paperless-ngx) inbox. Keep the final say.**

Paperless Archivist is a self-hosted AI companion for Paperless-ngx. It reads
scans with vision OCR, extracts metadata and suggests tags. Review one invoice,
then let Archivist work through your backlog at a pace you set.

[**Quick start**](#quick-start) · [See an invoice](#one-invoice-three-dates) · [Compare projects](#compare-paperless-tools) · [User guide](docs/USER_GUIDE.md) · [AI agents](#ai-agents-and-integrations)

[First run](#first-run-checklist) · [Changelog](CHANGELOG.md) · [Release notes](docs/RELEASE_NOTES.md) · [Project checks](https://github.com/ressl/paperless-archivist/actions/workflows/project.yml)

<picture>
  <source media="(max-width: 540px) and (prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-mobile-dark.png">
  <source media="(max-width: 540px)" srcset="assets/screenshots/dashboard-mobile.png">
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-dark.png">
  <img src="assets/screenshots/dashboard.png" alt="Archivist dashboard showing 48 open documents, 3 running jobs and 12 documents awaiting review">
</picture>

*Demo archive with synthetic data · [Light](assets/screenshots/dashboard.png) · [Dark](assets/screenshots/dashboard-dark.png) · [Seven interface languages](docs/USER_GUIDE.md#interface-language)*

## Why Archivist

✅ **Catch filing mistakes.** Check a proposed title, correspondent, document type or date beside the scan. Edit, approve, reject or retry the suggestion.

✅ **Clear a backlog in stages.** Select documents by tag and cap hourly and daily volumes. Workers can resume interrupted jobs.

✅ **Choose where AI runs.** Use [Ollama](docs/USER_GUIDE.md#local-ollama) locally, or connect OpenAI, Anthropic, Ollama Cloud or an OpenAI-compatible endpoint. You can use separate text and vision models.

✅ **Check the source.** [Document chat](docs/API_REFERENCE.md#document-chat) uses retrieval-augmented generation (RAG). Ask a question across documents, read the cited passage and open the matching record in Paperless.

✅ **Trace a decision.** Compare saved prompt versions, inspect review and apply events, verify the audit chain and export a CSV.

## One invoice, three dates

An invoice was **issued on 6 March**, scanned on **12 March** and is **due on 5 April**.
With date updates enabled, Archivist proposes 6 March as the document date.
The [review queue](docs/USER_GUIDE.md#review-flow) shows the existing value,
the proposed date and the evidence from the scan.

<picture>
  <source media="(max-width: 540px)" srcset="assets/screenshots/review-mobile.png">
  <img src="assets/screenshots/review.png" alt="Review of invoice INV-1042 with the date, evidence, editable field and approval controls">
</picture>

Later, ask **“When is the invoice for the office chairs due?”** The answer links
back to the invoice so you can check the payment deadline yourself.

<details>
<summary>See the answer and its source in Document Chat</summary>

<picture>
  <source media="(max-width: 540px)" srcset="assets/screenshots/chat-mobile.png">
  <img src="assets/screenshots/chat.png" alt="The demo chat cites invoice INV-1042 and shows the amount of $480 due on 5 April">
</picture>

</details>

## Compare Paperless tools

[Paperless-ngx itself](https://github.com/paperless-ngx/paperless-ngx/blob/v3.6.0/docs/usage.md#ai-features)
offers optional AI suggestions and document chat. Choose **Archivist** when you
want a shared review queue, a dry run before automatic changes and a verifiable
record of decisions.

All five companions below support **local Ollama**. The differences start with
how you review changes and check what happened afterwards.

| Project | Review tools | Dry run or preview | Verify audit hash chain | Document chat | OCR examples | Built-in MCP server |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Archivist** | **Editable queue** | ✅ **Send to review** | ✅ | ✅ | Vision | No |
| [paperless-gpt](https://github.com/icereed/paperless-gpt/blob/v0.31.0/README.md) | Edit suggestions | ✅ Preview API | — | Ad hoc analysis | Vision, Docling | — |
| [Paperless-AI](https://github.com/clusterzx/paperless-ai/blob/v4.9.4/README.md) | Review and undo | ✅ Workflow test | — | ✅ | PaddleOCR, vision | ✅ |
| [Paperless-AIssist](https://github.com/nyxtron/paperless-aissist/blob/v0.14.4/README.md) | Flag uncertainty | ✅ Document preview | — | ✅ | Vision | ✅ |
| [Taan Mind](https://github.com/zademy/taan-mind/blob/v1.0.31/README.md) | Metadata editor | — | — | ✅ | Ollama, MuPDF | — |

✅ Documented support · **—** Unconfirmed in the linked sources

[Compare workflows, versions and sources](docs/COMPARISON.md) · Checked 13 December 2026

## Quick start

You need Docker with Compose, a running Paperless-ngx instance, its API token
and a model provider. The standard stack includes PostgreSQL 18, the API,
the web interface and a worker.

```bash
git clone https://github.com/ressl/paperless-archivist.git
cd paperless-archivist
cp deploy/compose/.env.example deploy/compose/.env
```

**Before starting**, edit `deploy/compose/.env`. Replace `POSTGRES_PASSWORD`,
`ARCHIVIST_ADMIN_PASSWORD` and `ARCHIVIST_SECRET_KEY` with distinct random
values. Run `openssl rand -hex 32` once per value. Keep the secret key across
upgrades.

```bash
docker compose --env-file deploy/compose/.env \
  -f deploy/compose/docker-compose.yml up -d --build
```

### First run checklist

Use a fictional invoice in a test archive for your first review.

1. Open [http://127.0.0.1:8080](http://127.0.0.1:8080) and sign in with the admin credentials from `.env`.
2. In **Settings**, enter the Paperless URL and token, select your models and test both connections.
3. Keep **Manual trigger + review** selected. Sync the inventory, queue one document and open **Review**.
4. Compare the proposed OCR, supplier and date with the invoice. Leave the review pending until the values look right.
5. Before enabling automation, run the Paperless consistency check and preview the affected documents.

[Compose with Ollama](docs/INSTALLATION.md#docker-compose-with-ollama) · [Reverse proxy and external PostgreSQL](deploy/compose/README.md) · [Kubernetes](deploy/kubernetes/README.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)

## Workflow modes

| Mode | Selection | Approval |
| --- | --- | --- |
| **Manual trigger + review** | You or a Paperless trigger tag | A reviewer |
| **Autopilot selector + review** | Archivist finds missing work | A reviewer |
| **Full autopilot** | Archivist finds missing work | Archivist applies validated changes |

Try **Dry-run** in full autopilot to send proposed changes to the review queue.
Check the results before enabling automatic writes. [Workflow settings and limits](docs/USER_GUIDE.md#workflow-modes)

Paperless-ngx remains the system of record. The Rust API and worker send changes
through the Paperless REST API. Archivist stores its inventory, jobs, reviews and
chat history in PostgreSQL. Hosted models receive document content for the tasks
you enable.
[Deployment and data handling](docs/SECURITY.md) · [Operations](docs/OPERATIONS.md) · [Upgrades](docs/RELEASE_NOTES.md)

## AI agents and integrations

- **Evaluate the project** with the [machine-readable documentation index](llms.txt) and [feature reference](docs/FEATURE_REFERENCE.md).
- **Build an integration** with the [OpenAPI specification](openapi/openapi.yaml) and [API reference](docs/API_REFERENCE.md). Check each operation's authentication requirements. Review decisions and chat require an interactive session.
- **Work on the code** with the [repository guide](AGENTS.md), [AI agent guide](docs/AI_AGENT_GUIDE.md), [development setup](docs/DEVELOPMENT.md) and [architecture decisions](docs/ARCHITECTURE_DECISIONS.md).

## Get involved

[Browse the documentation](docs/README.md) · [Contribute](CONTRIBUTING.md) · [Report a bug](https://github.com/ressl/paperless-archivist/issues) · [Report a security issue](SECURITY.md) · [AGPL-3.0-or-later](LICENSE)

## License

Copyright (c) 2026 Robert Ressl and contributors.

Paperless Archivist is licensed under the [GNU Affero General Public License](LICENSE),
version 3 or, at your option, any later version (`AGPL-3.0-or-later`).

---

<!-- ressl-footer -->

**Robert Ressl** · [ressl.ch](https://ressl.ch) · [@ressl](https://github.com/ressl)

## Support the project

You can [star the repository](https://github.com/ressl/paperless-archivist) or support development through [GitHub Sponsors](https://github.com/sponsors/ressl).

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-ffdd00?logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/ressl)
