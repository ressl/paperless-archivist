# Working on Paperless Archivist

Read [the detailed agent guide](docs/AI_AGENT_GUIDE.md) and [contribution guidelines](CONTRIBUTING.md) before changing a workflow.

## Find the right layer

- HTTP routes and request handling live in `crates/archivist-api/`. For API changes, review the contract under `openapi/` and regenerate the frontend client.
- Background jobs live in `crates/archivist-worker/`. Check domain validation in `crates/archivist-core/`, document updates in `crates/archivist-apply/` and the REST client in `crates/archivist-paperless/`.
- The interface is in `frontend/`. For storage changes, review `migrations/` and the [migration guide](docs/MIGRATIONS.md).

Keep Paperless-ngx as the source of record. Use the REST client for document changes. Preserve review, validation, audit and retry behaviour. The browser talks to Archivist. Use fictional data in tests and screenshots.

## Verify the change

- For Rust, run `cargo fmt --all -- --check` and `cargo test --workspace --locked`. The full CI suite uses PostgreSQL and additional services listed in `.github/workflows/ci.yml`.
- From `frontend/`, use `pnpm install --frozen-lockfile`, then `pnpm typecheck` and `pnpm build`. After contract changes run `pnpm generate:client` and review its diff. For UI changes include `pnpm accessibility:check` and `pnpm test:a11y`.
- Check the [first-run steps](README.md#first-run-checklist) against a disposable test instance when a change affects setup or document review. Say which services and checks were available.

## Documentation and releases

Keep the example in [README.md](README.md) and the unreleased section in [CHANGELOG.md](CHANGELOG.md) current. Stage the changed guides, then follow the [index refresh instructions](https://github.com/ressl/.github/blob/9b3abcb83ca5d36ce42f20208f8bea1dc4857e49/project-checks/README.md) to update `llms.txt`. Preserve its curated introduction.

Use a [Semantic Versioning](https://semver.org/) tag such as `v1.2.3` or `v1.2.3-rc.1` for new releases. Attach any packaged files to the draft before publication. Publishing a release starts the source inventory and signed checksum workflow. Run **Release verification** manually to preview the inventory and checksums without publishing. Leave releases to the maintainer.
