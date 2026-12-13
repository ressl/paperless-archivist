# Accessibility in Paperless Archivist

The aim is to let people review documents, change metadata and use settings
with a keyboard, browser zoom and assistive technology in a desktop or mobile
browser. Large tables can require horizontal scrolling. A desktop viewport
gives more room for batch review.

## Report a barrier

[Open an accessibility issue](https://github.com/ressl/paperless-archivist/issues/new?template=accessibility.yml)
or email [Robert Ressl](mailto:rr@ressl.ch) with the subject
`Paperless Archivist accessibility`. Describe the view, task and barrier.
Browser, zoom and assistive technology details are optional. Use invented
examples and omit document contents, account details and medical information.

## Scope of the original review

The findings below describe the v1.0 release review. Later screens and
changes may need separate testing. The checklist is a starting point for
manual checks and does not certify accessibility conformance.

Paperless Archivist is an operational tool. The v1.0 accessibility target is
usable keyboard navigation, visible focus, labelled inputs, non-crashing
tooltips, screen-reader-friendly feedback, and sufficient color contrast for the
core workflows.

## Audited Areas

| Area | v1.0 status |
| --- | --- |
| Login | Labelled username/password fields, language selector, SSO link, visible focus. |
| Dashboard | Main landmark, labelled range tabs, labelled workflow mode controls, status text (badges are plain text, not live regions). |
| Inventory | Reload and trigger actions use accessible button names and table text. |
| Review | Selection checkbox, batch actions, editable fields, approve/reject actions. |
| Settings | Labelled inputs, provider model dropdown labels, connection feedback live region. |
| Prompts | Keyboard-focusable stage rail, prompt editor labels, tooltip escape/outside close. |
| Chat | Labelled document IDs and question fields, session list buttons. |
| Users/Tokens | Labelled create/reset/rotate/revoke controls. |

## Implemented Fixes

- Global `:focus-visible` styles for buttons, links, inputs, selects, and
  textareas.
- Provider model dropdowns have explicit accessible labels.
- Ollama refresh icon button has an accessible label.
- Admin user and API token forms no longer rely only on placeholders.
- Tooltip components support hover, focus, tap, Escape, and outside click/tap.
- Connection-test feedback uses `aria-live="polite"` and status/alert roles.
- A "Skip to main content" link is the first focusable element and moves focus
  to the `<main>` landmark; sidebar entries are links and the current page
  carries `aria-current="page"`.
- Below 860px the sidebar navigation collapses behind a Menu toggle
  (`aria-expanded`), so page content is reachable without scrolling past it.

## Automated Check

The project includes a no-dependency static guard for critical accessibility
markers:

```bash
npm --prefix frontend run accessibility:check
```

The check is intentionally small and fast. It does not replace manual testing or
browser-based audits, but it prevents accidental removal of core accessibility
patterns.

## Manual Keyboard Checklist

Before a GA release:

1. Log in using keyboard only.
2. Move through sidebar navigation with Tab and Shift+Tab.
3. Change dashboard range and workflow mode using keyboard only.
4. Open Settings, test Paperless/provider, and confirm feedback is announced
   visually and remains readable.
5. Open both model recommendation and prompt info tooltips, then close with Esc.
6. Select review items, edit a field, and approve/reject using keyboard only.
7. Create and revoke an API token using keyboard only.

## Known Limitations

- Full screen-reader testing should be repeated with the exact browser/OS
  combinations used by operators.
- Data-heavy tables are horizontally scrollable on small screens; mobile
  operation is supported for administration, but desktop remains the primary
  layout for bulk review.
- The static guard checks the text colour tokens (`--text`, `--ink`, `--ink-2`,
  `--muted`) against `--base`, `--surface` and `--surface-2` for WCAG AA
  (4.5:1), but it cannot see one-off colours or rendered combinations. Other
  color changes should be checked manually before release.
