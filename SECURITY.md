# Security Policy

Paperless Archivist handles private document metadata and may process document
content through local or external AI providers. Security reports are taken
seriously.

## Supported versions

Use the [latest stable release](https://github.com/ressl/paperless-archivist/releases/latest)
as the reference for a fix. Reports about older releases and development
builds are welcome. Include the exact version or commit so the maintainer
can assess which releases are affected. Backports are evaluated individually.

## Report a concern privately

[Send a private report on GitHub](https://github.com/ressl/paperless-archivist/security/advisories/new)
or email [Robert Ressl](mailto:rr@ressl.ch) with the subject
`Paperless Archivist security`. English and German are welcome.
Keep sensitive details out of public issues, pull requests and comments.

Please include the following if available.

- affected version or commit
- deployment mode
- whether authentication is required
- impact on document content, Paperless metadata, credentials, audit data, or
  availability
- reproduction steps using example data only

Do not include real document content, API keys, cookies, access tokens, private
hostnames, or credential URLs in reports or attachments.

## Security Boundaries

- The frontend talks only to the Archivist backend.
- Archivist uses the Paperless REST API and never writes directly to the
  Paperless database.
- Provider keys and Paperless tokens are secret references and are not returned
  after save.
- Browser mutations use sessions plus CSRF.
- Passwords are hashed with Argon2id.
- Roles and API token scopes are enforced by the backend.
- Important settings, security, prompt, review, job, chat, and apply actions are
  audited.

See `docs/SECURITY_DESIGN.md` for the full design.
