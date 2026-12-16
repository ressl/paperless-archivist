import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type AuditEvent, type AuditQueryParams } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { replaceLocation } from '../lib/router';

expect.extend(toHaveNoViolations);

const event = (id: string, overrides: Partial<AuditEvent> = {}): AuditEvent => ({
  id,
  event_type: 'document.patch_confirmed',
  actor_type: 'user',
  actor_id: 'u-1',
  actor_username: 'alice',
  paperless_document_id: 42,
  outcome: 'success',
  created_at: '2026-09-27T10:00:00Z',
  has_changes: true,
  ...overrides
});

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      auditSearch: vi.fn(),
      auditEvent: vi.fn(),
      auditIntegrity: vi.fn(async () => ({
        ok: true,
        checked_events: 0,
        v1_events: 0,
        v2_events: 0,
        legacy_events: 0,
        legacy_precision_events: 0
      }))
    }
  };
});

const searchMock = vi.mocked(api.auditSearch);
const detailMock = vi.mocked(api.auditEvent);

async function renderAudit() {
  const { Audit } = await import('./Audit');
  render(
    <I18nProvider>
      <Audit setError={() => undefined} />
    </I18nProvider>
  );
}

describe('<Audit> filters, paging and diff (#448)', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/audit');
    searchMock.mockImplementation(async (params: AuditQueryParams) =>
      params.cursor
        ? { items: [event('e-2', { paperless_document_id: 41, has_changes: false })], next_cursor: null }
        : { items: [event('e-1')], next_cursor: 'cursor-1' }
    );
  });

  it('retains pagination when the applied filters do not change', async () => {
    await renderAudit();
    await screen.findByRole('button', { name: 'Load older events' });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }));
    expect(await screen.findByText('41')).toBeInTheDocument();
  });

  it('sends server-side filters, mirrors them into the URL and pages with the cursor', async () => {
    await renderAudit();
    expect(await screen.findByText('alice')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Actor (username or ID)'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Document ID'), { target: { value: '42' } });
    fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'failed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));

    await waitFor(() =>
      expect(searchMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ actor: 'alice', document_id: '42', outcome: 'failed', limit: 100 }),
        expect.anything()
      )
    );
    expect(window.location.search).toBe('?actor=alice&document_id=42&outcome=failed');

    fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }));
    await waitFor(() =>
      expect(searchMock).toHaveBeenLastCalledWith(expect.objectContaining({ actor: 'alice', cursor: 'cursor-1' }), expect.anything())
    );
    expect(await screen.findByText('41')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older events' })).not.toBeInTheDocument();
  });

  it('exports all applied filters and disables exports while edits are pending or invalid', async () => {
    await renderAudit();
    expect(await screen.findByRole('link', { name: 'Export CSV' })).toHaveAttribute('href', '/api/audit/export.csv');
    const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    change('Actor type', 'worker');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText(/Apply or cancel your edits/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Actor type')).toHaveValue('');
    expect(screen.getByRole('link', { name: 'Export CSV' })).toBeInTheDocument();

    const apply = screen.getByRole('button', { name: 'Apply filters' });
    change('Actor type', 'user');
    change('Event type', ' settings.updated ');
    change('Document ID', '0');
    expect(apply).toBeDisabled();
    change('Document ID', '42');
    change('From (UTC)', '2026-04-18');
    change('To (UTC)', '2026-04-17');
    expect(apply).toBeDisabled();
    expect(screen.getByText(/end date must be/)).toBeInTheDocument();
    change('To (UTC)', '2026-04-18');
    fireEvent.click(apply);
    const link = await screen.findByRole('link', { name: 'Export filtered CSV' });
    expect(link).toHaveAttribute('href',
      '/api/audit/export.csv?actor_type=user&event_type=settings.updated&document_id=42&from=2026-04-18&to=2026-04-18');
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }));
    expect(await screen.findByText('41')).toBeInTheDocument();
    expect(link).toHaveAttribute('href', '/api/audit/export.csv' + window.location.search);
  });

  it('keeps timestamp bounds, bad dates and custom outcomes visible on direct links', async () => {
    window.history.replaceState(null, '', '/audit?from=2026-02-31&to=2026-03-02T02%3A21%3A00Z&outcome=archived');
    await renderAudit();
    await screen.findByText('alice');
    expect(screen.getByLabelText('From (UTC)')).toHaveValue('2026-02-31');
    expect(screen.getByLabelText('To (UTC)')).toHaveValue('2026-03-02T02:21:00Z');
    expect(screen.getByLabelText('Outcome')).toHaveValue('archived');
  });

  it('ignores old cursor responses even after navigating away and back to the same query', async () => {
    await renderAudit();
    const older = await screen.findByRole('button', { name: 'Load older events' });
    let finish!: (page: Awaited<ReturnType<typeof api.auditSearch>>) => void;
    searchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(older);
    const signal = searchMock.mock.calls.at(-1)?.[1]?.signal;
    act(() => replaceLocation('/audit?actor_type=worker'));
    await waitFor(() => expect(screen.getByLabelText('Actor type')).toHaveValue('worker'));
    expect(signal?.aborted).toBe(true);
    act(() => replaceLocation('/audit'));
    await screen.findByText('alice');
    await act(async () => finish({ items: [event('old', { actor_username: 'bob' })], next_cursor: null }));
    expect(screen.queryByText('bob')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load older events' })).toBeEnabled();
  });

  it('removes a previous verification result when a recheck fails', async () => {
    await renderAudit();
    await screen.findByText('Audit chain verified');
    vi.mocked(api.auditIntegrity).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Verify chain' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verify chain' })).toBeEnabled());
    expect(screen.queryByText('Audit chain verified')).not.toBeInTheDocument();
  });

  it('restores filters from the URL on reload', async () => {
    window.history.replaceState(null, '', '/audit?event_type=review.applied');
    await renderAudit();
    await waitFor(() =>
      expect(searchMock).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'review.applied' }), expect.anything())
    );
    expect(screen.getByLabelText('Event type')).toHaveValue('review.applied');
  });

  it('shows the before/after diff of an event in an accessible drawer', async () => {
    detailMock.mockResolvedValue({
      ...event('e-1'),
      before: { title: 'Old', correspondent: 7 },
      after: { title: 'New', correspondent: 7, document_type: 3 }
    });
    await renderAudit();
    fireEvent.click(await screen.findByRole('button', { name: /Show changes of document.patch_confirmed/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Changes: document.patch_confirmed' });
    const table = await within(dialog).findByRole('table', { name: 'Before/after differences' });
    const rows = within(table).getAllByRole('row');
    // header + title (changed) + document_type (added); the unchanged correspondent is hidden
    expect(rows).toHaveLength(3);
    expect(within(table).getByText('Old')).toBeInTheDocument();
    expect(within(table).getByText('New')).toBeInTheDocument();
    expect(within(table).queryByText('correspondent')).not.toBeInTheDocument();
    expect(detailMock).toHaveBeenCalledWith('e-1', expect.anything());
    expect(await axe(dialog)).toHaveNoViolations();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
