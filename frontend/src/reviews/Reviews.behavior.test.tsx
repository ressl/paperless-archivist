import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type ReviewItem } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { UnsavedChangesProvider } from '../lib/unsavedChanges';

expect.extend(toHaveNoViolations);

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      reviews: vi.fn(),
      editReview: vi.fn(async () => ({ ok: true })),
      approveReview: vi.fn(async () => ({ ok: true })),
      rejectReview: vi.fn(async () => ({ ok: true })),
      batchReview: vi.fn(async (ids: string[]) => ({ ok: true, succeeded: ids, failed: [] })),
      autoFixReviewPreview: vi.fn(),
      autoFixReviewBulk: vi.fn(async () => ({ applied: 2, rejected: 1, errors: [] })),
      autoFixReviewSingle: vi.fn(async () => ({ action: 'applied' as const }))
    }
  };
});

type ReviewsPage = { items: ReviewItem[]; total: number; has_more: boolean };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function review(id: string, documentId: number): ReviewItem {
  return {
    id,
    paperless_document_id: documentId,
    stage: 'title',
    status: 'pending',
    suggested_patch: { title: `Title ${documentId}` },
    edited_patch: null,
    validation_warnings: [],
    debug_context: null,
    created_at: '2026-09-01T00:00:00Z'
  };
}

const r1 = review('r-1', 101);
const r2 = review('r-2', 102);
const r3 = review('r-3', 103);
const page = (items: ReviewItem[], total = items.length, hasMore = false): ReviewsPage => ({
  items,
  total,
  has_more: hasMore
});

const reviewsMock = vi.mocked(api.reviews);

async function renderReviews() {
  const { Reviews } = await import('./Reviews');
  const setError = vi.fn();
  const setSuccess = vi.fn();
  render(
    <I18nProvider>
      <UnsavedChangesProvider>
        <Reviews setError={setError} setSuccess={setSuccess} />
      </UnsavedChangesProvider>
    </I18nProvider>
  );
  return { setError, setSuccess };
}

function card(documentId: number) {
  return screen.getByText(`Document ${documentId}`).closest('article') as HTMLElement;
}

function startBatch(action: RegExp) {
  // Limit role queries to the queue controls, even with hundreds of review cards.
  const controls = within(screen.getByRole('group', { name: 'Review Queue' }));
  fireEvent.click(controls.getByRole('button', { name: /Select all/ }));
  fireEvent.click(controls.getByRole('button', { name: action }));
}

describe('<Reviews> behaviour', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.mocked(api.batchReview).mockImplementation(async (ids: string[]) => ({ ok: true, succeeded: ids, failed: [] }));
  });

  it('keeps an edited title out of unedited decisions, keyboard shortcuts and bulk actions', async () => {
    reviewsMock.mockResolvedValue(page([{ ...r1, stage: 'metadata' }, r2]));
    await renderReviews();
    await screen.findByText('Document 101');
    const first = within(card(101));
    const title = first.getByRole('textbox');
    fireEvent.change(title, { target: { value: 'Corrected invoice' } });
    fireEvent.focus(card(101));
    fireEvent.keyDown(window, { key: 'a' });
    fireEvent.keyDown(window, { key: 'r' });
    expect(api.approveReview).not.toHaveBeenCalled();
    expect(api.rejectReview).not.toHaveBeenCalled();
    expect(first.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(first.getByRole('button', { name: 'Reject' })).toBeDisabled();
    expect(first.getByRole('button', { name: 'Fix' })).toBeDisabled();
    expect(first.getByRole('button', { name: /Retry with/ })).toBeDisabled();
    expect(first.getByRole('button', { name: 'Apply edited' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Auto-Fix all' })).toBeDisabled();

    // Other documents are still actionable, including in a batch.
    fireEvent.click(within(card(102)).getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeEnabled();
    fireEvent.click(first.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject selected' })).toBeDisabled();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);

    fireEvent.click(first.getByRole('button', { name: 'Reset edits' }));
    expect(title).toHaveValue('Title 101');
    expect(first.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeEnabled();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  });

  it('protects a draft when retrying a sibling review would discard the same document', async () => {
    reviewsMock.mockResolvedValue(page([r1, { ...r2, stage: 'metadata', paperless_document_id: 101, paperless_title: 'Sibling' }]));
    await renderReviews();
    await screen.findByText('Document 101');
    const title = within(card(101)).getByRole('textbox');
    fireEvent.change(title, { target: { value: 'Edited' } });
    expect(screen.getByRole('button', { name: /Retry with/ })).toBeDisabled();
    fireEvent.change(title, { target: { value: 'Title 101' } });
    expect(screen.getByRole('button', { name: /Retry with/ })).toBeEnabled();
  });

  it('keeps an off-page draft separate from decisions and finds its new page', async () => {
    const draft = { ...r2, id: '60259347-c551-417b-ab8f-03431952b807' };
    reviewsMock.mockResolvedValueOnce({ ...page([r1, draft], 12, true), offset: 0 })
      .mockResolvedValueOnce({ ...page([r3], 15, true), offset: 0 })
      .mockResolvedValue({ ...page([draft], 15), offset: 14 });
    await renderReviews();
    await screen.findByText('Document 102');
    fireEvent.change(within(card(102)).getByRole('textbox'), { target: { value: 'Invoice 2' } });
    fireEvent.click(within(card(101)).getByRole('button', { name: 'Approve' }));
    await screen.findByText('Document 103');
    const edited = within(card(102));
    expect(edited.getByRole('textbox')).toHaveValue('Invoice 2');
    expect(edited.getByRole('button', { name: 'Apply edited' })).toBeDisabled();
    expect(edited.getByRole('checkbox')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Auto-fix this page' })).toBeDisabled();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    fireEvent.click(edited.getByRole('button', { name: 'Find review' }));
    await waitFor(() => expect(reviewsMock).toHaveBeenLastCalledWith(100, expect.objectContaining({ focusId: draft.id })));
    await waitFor(() => expect(edited.getByRole('button', { name: 'Apply edited' })).toBeEnabled());
    expect(edited.getByRole('textbox')).toHaveValue('Invoice 2');
    expect(screen.queryByText('Document 103')).toBeNull();
  });

  it('retains a copyable draft when someone else has already decided the review', async () => {
    reviewsMock.mockResolvedValueOnce(page([r1, r2])).mockResolvedValue(page([]));
    await renderReviews();
    await screen.findByText('Document 102');
    fireEvent.change(within(card(102)).getByRole('textbox'), { target: { value: 'Still useful' } });
    fireEvent.click(within(card(101)).getByRole('button', { name: 'Approve' }));
    const locate = await screen.findByRole('button', { name: 'Find review' });
    fireEvent.click(locate);
    await screen.findByText(/no longer pending/i);
    const edited = within(card(102));
    expect(edited.getByRole('textbox')).toHaveValue('Still useful');
    expect(edited.getByRole('button', { name: 'Apply edited' })).toBeDisabled();
    fireEvent.click(edited.getByRole('button', { name: 'Reset edits' }));
    expect(screen.queryByText('Document 102')).toBeNull();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  });

  it('freezes a submitted edit and keeps the other card editable until its own decision', async () => {
    const pending = deferred<{ ok: boolean }>();
    vi.mocked(api.editReview).mockReturnValueOnce(pending.promise);
    reviewsMock.mockResolvedValueOnce(page([r1, r2])).mockResolvedValue(page([r2]));
    await renderReviews();
    await screen.findByText('Document 101');
    const first = within(card(101));
    fireEvent.change(first.getByRole('textbox'), { target: { value: 'Invoice 1' } });
    fireEvent.click(first.getByRole('button', { name: 'Apply edited' }));
    expect(first.getByRole('textbox')).toBeDisabled();
    expect(within(card(102)).getByRole('textbox')).toBeEnabled();
    await act(async () => pending.resolve({ ok: true }));
    await waitFor(() => expect(screen.queryByText('Document 101')).not.toBeInTheDocument());
    expect(api.editReview).toHaveBeenCalledWith('r-1', { title: 'Invoice 1' });
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  });

  it('does not offer to decide the same item twice when the follow-up refresh fails', async () => {
    reviewsMock.mockResolvedValueOnce(page([r1]))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(page([r2]));
    await renderReviews();
    await screen.findByText('Document 101');
    const first = within(card(101));
    fireEvent.click(first.getByRole('button', { name: 'Approve' }));
    await screen.findByText('offline');
    expect(first.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Auto-Fix all' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Document 102');
    expect(within(card(102)).getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(api.approveReview).toHaveBeenCalledTimes(1);
  });

  it.each(['approve', 'reject'] as const)('splits large %s selections into batches of at most 100 (#455)', async (decision) => {
    const items = Array.from({ length: 205 }, (_, index) => review(`batch-${index}`, 1000 + index));
    reviewsMock.mockResolvedValue(page(items));
    await renderReviews();
    await screen.findByText('Document 1000');
    const action = decision === 'approve' ? /Approve selected/ : /Reject selected/;
    startBatch(action);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('205');
    fireEvent.click(within(dialog).getByRole('button', { name: action }));

    await waitFor(() => expect(api.batchReview).toHaveBeenCalledTimes(3));
    const calls = vi.mocked(api.batchReview).mock.calls;
    expect(calls.map(([ids]) => ids.length)).toEqual([100, 100, 5]);
    expect(calls.flatMap(([ids]) => ids)).toEqual(items.map((item) => item.id));
    expect(calls.every(([, value]) => value === decision)).toBe(true);
    await waitFor(() => expect(reviewsMock).toHaveBeenCalledTimes(2));
  });

  it('aggregates item failures across chunks and still processes the remaining selection (#455)', async () => {
    const items = Array.from({ length: 101 }, (_, index) => review(`partial-${index}`, 2000 + index));
    reviewsMock.mockResolvedValue(page(items));
    vi.mocked(api.batchReview)
      .mockResolvedValueOnce({ ok: false, succeeded: [], failed: [{ id: items[0].id, error: 'conflict' }] })
      .mockResolvedValueOnce({ ok: false, succeeded: [], failed: [{ id: items[100].id, error: 'missing' }] });
    const { setError } = await renderReviews();
    await screen.findByText('Document 2000');
    startBatch(/Approve selected/);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /Approve selected/ }));

    await waitFor(() => expect(api.batchReview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(setError).toHaveBeenCalledWith(expect.stringMatching(/2.*conflict/)));
    expect(reviewsMock).toHaveBeenCalledTimes(2);
  });

  it('refreshes after a later chunk fails at the transport level (#455)', async () => {
    const items = Array.from({ length: 101 }, (_, index) => review(`network-${index}`, 3000 + index));
    reviewsMock.mockResolvedValueOnce(page(items)).mockResolvedValue(page(items.slice(100)));
    vi.mocked(api.batchReview)
      .mockImplementationOnce(async (ids) => ({ ok: true, succeeded: ids, failed: [] }))
      .mockRejectedValueOnce(new Error('network down'));
    const { setError } = await renderReviews();
    await screen.findByText('Document 3000');
    startBatch(/Reject selected/);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /Reject selected/ }));

    await waitFor(() => expect(setError).toHaveBeenCalledWith('network down'));
    await waitFor(() => expect(screen.queryByText('Document 3000')).not.toBeInTheDocument());
    expect(screen.getByText('Document 3100')).toBeInTheDocument();
  });

  it('drops a single-decided item from the selection (#418)', async () => {
    reviewsMock.mockResolvedValueOnce(page([r1, r2])).mockResolvedValue(page([r2]));
    await renderReviews();
    await screen.findByText('Document 101');

    fireEvent.click(within(card(101)).getByRole('checkbox'));
    fireEvent.click(within(card(102)).getByRole('checkbox'));
    expect(screen.getByRole('button', { name: /Clear selection/ })).toBeInTheDocument();

    fireEvent.click(within(card(101)).getByRole('button', { name: /^Approve$/ }));
    await waitFor(() => expect(screen.queryByText('Document 101')).not.toBeInTheDocument());

    // r-2 stays selected and is the only visible item, so select-all reads
    // "Clear selection"; the batch sends only the still-pending id.
    expect(screen.getByRole('button', { name: /Clear selection/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Approve selected/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve 1 review item(s)?' });
    fireEvent.click(within(dialog).getByRole('button', { name: /Approve selected/ }));
    await waitFor(() => expect(api.batchReview).toHaveBeenCalledWith(['r-2'], 'approve'));
  });

  it('keeps the select-all label consistent after a reload removes selected items (#418)', async () => {
    reviewsMock.mockResolvedValueOnce(page([r1, r2])).mockResolvedValue(page([r2, r3]));
    await renderReviews();
    await screen.findByText('Document 101');

    fireEvent.click(screen.getByRole('button', { name: /Select all/ }));
    fireEvent.click(within(card(101)).getByRole('button', { name: /^Reject$/ }));
    await screen.findByText('Document 103');

    // Only r-2 is still selected out of two visible items.
    expect(screen.getByRole('button', { name: /Select all/ })).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('ignores an older reload that resolves after a newer one (#419)', async () => {
    const slowLoadMore = deferred<ReviewsPage>();
    reviewsMock
      .mockResolvedValueOnce(page([r1, r2], 150, true))
      .mockReturnValueOnce(slowLoadMore.promise)
      .mockResolvedValueOnce(page([r2], 149, false));
    await renderReviews();
    await screen.findByText('Document 101');

    // "Load more" starts a slow request, then approving r-1 starts a newer one.
    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    await waitFor(() => expect(reviewsMock).toHaveBeenCalledTimes(2));
    fireEvent.click(within(card(101)).getByRole('button', { name: /^Approve$/ }));
    await waitFor(() => expect(screen.queryByText('Document 101')).not.toBeInTheDocument());

    // The stale snapshot (still containing r-1) arrives last and is dropped.
    await act(async () => slowLoadMore.resolve(page([r1, r2], 150, true)));
    expect(screen.queryByText('Document 101')).not.toBeInTheDocument();
    expect(screen.getByText('Document 102')).toBeInTheDocument();
  });

  it('shows proposed Paperless creations even without a numeric correspondent or tags', async () => {
    const suggested_patch = {
      archivist_new_objects: { correspondent: 'Mountain Prints', tags: ['Local supplier', 'Hardware'] },
      standard_metadata: { field: 'correspondent', new_object: true }
    };
    reviewsMock.mockResolvedValue(page([{ ...r1, stage: 'metadata', suggested_patch }]));
    await renderReviews();
    await screen.findByText('Document 101');
    const first = within(card(101));
    for (const label of ['Proposed new correspondent', 'Mountain Prints', 'Proposed new tags', 'Hardware', 'Local supplier']) {
      expect(first.getByText(label)).toBeVisible();
    }
    expect(first.getByRole('button', { name: 'Fix' })).toBeDisabled();
    expect(first.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('labels actual tag and field IDs without dropping false, zero or missing catalog entries', async () => {
    const suggested_patch = {
      tags: [41, 57],
      custom_fields: [{ field: 23, value: false }, { field: 71, value: 0 }, { field: 99, value: true }],
      standard_metadata: { field: 'tags', suggested_names: ['Discarded tag'] }
    };
    reviewsMock.mockResolvedValue({
      ...page([{ ...r1, stage: 'metadata', suggested_patch }]),
      catalog: { tags: { 41: 'Office' }, custom_fields: { 23: 'Paid' } }
    });
    await renderReviews();
    await screen.findByText('Document 101');
    const first = within(card(101));
    for (const value of ['Office', '#57', 'Paid', 'No', '#71', '0', '#99', 'Yes']) {
      expect(first.getByText(value)).toBeVisible();
    }
    expect(first.queryByText('Discarded tag')).toBeNull();
    expect(first.queryByText('Current: empty')).toBeNull();
  });

  it('shows only the effective edited proposal and distinguishes unknown from empty values', async () => {
    reviewsMock.mockResolvedValue(page([{
      ...r1, stage: 'metadata',
      suggested_patch: { tags: [11], archivist_new_objects: { correspondent: 'Original sender' } },
      edited_patch: { title: 'Corrected', tags: [22] }
    }, {
      ...r2, stage: 'metadata',
      suggested_patch: { title: 'Suggested', standard_metadata: { current_title: null } }
    }]));
    await renderReviews();
    await screen.findByText('Document 101');
    const first = within(card(101));
    expect(first.queryByText('Original sender')).toBeNull();
    expect(first.queryByText('#11')).toBeNull();
    expect(first.getByText('#22')).toBeVisible();
    expect(first.queryByText('Current: empty')).toBeNull();
    expect(within(card(102)).getByText('Current: empty')).toBeVisible();
  });

  it('can edit all fields in a composite metadata proposal', async () => {
    const suggested_patch = { title: 'Original', correspondent: 1, document_type: 3, created: '2025-03-04' };
    reviewsMock.mockResolvedValue(page([{ ...r1, stage: 'metadata', suggested_patch }]));
    await renderReviews();
    const input = await screen.findByDisplayValue('Original');
    expect(card(101).querySelectorAll('[data-review-edit]')).toHaveLength(4);
    fireEvent.change(input, { target: { value: 'Corrected' } });
    fireEvent.click(within(card(101)).getByRole('button', { name: 'Apply edited' }));
    await waitFor(() => expect(api.editReview).toHaveBeenCalledWith(r1.id, { ...suggested_patch, title: 'Corrected' }));
  });

  it('reloads the queue after a single approval conflict', async () => {
    reviewsMock.mockResolvedValue(page([r1]));
    vi.mocked(api.approveReview).mockRejectedValueOnce(new ApiError('changed', 409));
    const { setError } = await renderReviews();
    await screen.findByText('Document 101');
    fireEvent.click(within(card(101)).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(reviewsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(setError).toHaveBeenCalledWith('changed'));
  });

  it('confirms auto-fix with the same count it then processes (#421)', async () => {
    reviewsMock.mockResolvedValue(page([r1, r2, r3]));
    vi.mocked(api.autoFixReviewPreview).mockResolvedValue({
      total_pending: 3,
      preview_token: 'snapshot',
      skipped: 0,
      would_apply: 2,
      would_reject: 1,
      sample: []
    });
    const { setSuccess } = await renderReviews();
    await screen.findByText('Document 101');

    fireEvent.click(screen.getByRole('button', { name: /Auto-Fix all/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Auto-fix 3 review item(s)?' });
    expect(dialog).toHaveAccessibleDescription(/3 pending review items/);
    expect(within(dialog).getByText(/2 will be applied, 1 will be rejected/)).toBeInTheDocument();
    expect(await axe(dialog)).toHaveNoViolations();

    fireEvent.click(within(dialog).getByRole('button', { name: /Auto-Fix all/ }));
    const ids = [r1.id, r2.id, r3.id];
    expect(api.autoFixReviewPreview).toHaveBeenCalledWith(3, ids);
    await waitFor(() => expect(api.autoFixReviewBulk).toHaveBeenCalledWith(3, 'snapshot', ids));
    await waitFor(() => expect(setSuccess).toHaveBeenCalledWith(expect.stringMatching(/2 applied, 1 rejected/)));
  });

  it('pages through older reviews and restricts auto-fix to the visible page', async () => {
    const latest = { ...page([r1, r2], 3, true), offset: 0 };
    const older = { ...page([r3], 3), offset: 2 };
    reviewsMock.mockResolvedValueOnce(latest).mockResolvedValueOnce(older).mockResolvedValue(latest);
    vi.mocked(api.autoFixReviewPreview).mockResolvedValue({
      total_pending: 1,
      preview_token: 'older-snapshot',
      skipped: 0,
      would_apply: 1,
      would_reject: 0,
      sample: []
    });
    await renderReviews();
    await screen.findByText('Document 101');
    const title = within(card(101)).getByRole('textbox');
    fireEvent.change(title, { target: { value: 'Draft' } });
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset edits' }));
    fireEvent.click(within(card(101)).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('Document 103');
    expect(api.reviews).toHaveBeenLastCalledWith(100, expect.objectContaining({ offset: 2 }));
    expect(screen.getByText('3–3 of 3 pending')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Newer' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Review Queue' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Auto-fix this page' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(api.autoFixReviewPreview).toHaveBeenCalledWith(1, [r3.id]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Auto-fix this page' }));
    await waitFor(() => expect(api.autoFixReviewBulk).toHaveBeenCalledWith(1, 'older-snapshot', [r3.id]));
    await screen.findByText('Document 101');
    expect(screen.getByText('1–2 of 3 pending')).toBeInTheDocument();
    expect(within(card(101)).getByRole('checkbox')).not.toBeChecked();
  });

  it('keeps the previous window labelled correctly and retries a failed page change', async () => {
    const latest = { ...page([r1, r2], 3, true), offset: 0 };
    const older = { ...page([r3], 3), offset: 2 };
    reviewsMock.mockResolvedValueOnce(latest)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(older)
      .mockResolvedValue(latest);
    await renderReviews();
    await screen.findByText('Document 101');
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('network down');
    expect(screen.getByText('1–2 of 3 pending')).toBeInTheDocument();
    expect(within(card(101)).getByRole('button', { name: 'Approve' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Document 103');
    expect(api.reviews).toHaveBeenLastCalledWith(100, expect.objectContaining({ offset: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    await screen.findByText('Document 101');
    expect(api.reviews).toHaveBeenLastCalledWith(100, expect.objectContaining({ offset: 0 }));
  });

  it('does not run auto-fix or a batch when the confirmation is cancelled (#417)', async () => {
    reviewsMock.mockResolvedValue(page([r1, r2]));
    vi.mocked(api.autoFixReviewPreview).mockResolvedValue({
      total_pending: 2,
      preview_token: 'snapshot',
      skipped: 0,
      would_apply: 2,
      would_reject: 0,
      sample: []
    });
    await renderReviews();
    await screen.findByText('Document 101');

    fireEvent.click(screen.getByRole('button', { name: /Auto-Fix all/ }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.autoFixReviewBulk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Select all/ }));
    fireEvent.click(screen.getByRole('button', { name: /Reject selected/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Reject 2 review item(s)?' });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(dialog).not.toBeInTheDocument();
    expect(api.batchReview).not.toHaveBeenCalled();
  });

  it('distinguishes loading, empty and error states (#429)', async () => {
    const first = deferred<ReviewsPage>();
    reviewsMock.mockReturnValueOnce(first.promise);
    await renderReviews();

    const loading = await screen.findByRole('status', { busy: true });
    expect(loading).toHaveTextContent('Loading review queue');
    await act(async () => first.reject(new Error('backend down')));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load the review queue');
    expect(screen.queryByText('No reviews are waiting.')).not.toBeInTheDocument();

    reviewsMock.mockResolvedValueOnce(page([]));
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No reviews are waiting.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
