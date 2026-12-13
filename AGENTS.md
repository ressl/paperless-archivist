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
