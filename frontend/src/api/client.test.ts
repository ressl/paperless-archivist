import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, INVALID_RESPONSE_CODE, api, isAbortError, setUnauthorizedHandler } from './client';
import { localizedErrorMessage } from '../lib/ui';
import type { TFunction } from '../i18n/I18nProvider';

const fetchMock = vi.fn();

function respond(status: number, body: string, statusText = '') {
  return Promise.resolve(new Response(status === 204 ? null : body, { status, statusText }));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthorizedHandler(null);
});

describe('workflow preview', () => {
  it('uses the displayed revision for every manual queue request and keeps legacy URLs without one', async () => {
    fetchMock.mockImplementation(() => respond(200, '{}'));
    const revision = 'e43143e2-97de-4761-ae30-91add63a6061';
    const signal = new AbortController().signal;
    await api.batchPreview({ signal });
    await api.queueOcr(revision);
    await api.queueFull(revision);
    await api.rerunFailed(revision);
    await api.bulkRerun([14], ['metadata'], revision);
    await api.triggerDocument(14, ['ocr'], revision);
    await api.queueFull();
    expect(fetchMock.mock.calls[0][1].signal).toBe(signal);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/batches/preview',
      `/api/batches/ocr?expected_revision=${revision}`,
      `/api/batches/full?expected_revision=${revision}`,
      `/api/batches/rerun-failed?expected_revision=${revision}`,
      `/api/batches/rerun?expected_revision=${revision}`,
      `/api/documents/14/trigger?expected_revision=${revision}`,
      '/api/batches/full'
    ]);
  });

  it('distinguishes a proposed empty selection from the current workflow', async () => {
    fetchMock.mockImplementation(() => respond(200, '{}'));
    await api.workflowPreview();
    await api.workflowPreview({ stages: [] });
    await api.workflowPreview({ stages: ['ocr', 'metadata'] });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/workflow/preview',
      '/api/workflow/preview?stages=',
      '/api/workflow/preview?stages=ocr%2Cmetadata'
    ]);
  });

  it('can cancel loading and pins both control changes to the revision reviewed', async () => {
    const { signal } = new AbortController();
    const revision = 'a4257673-ad30-4236-9691-72f703297730';
    fetchMock.mockImplementation(() => respond(200, JSON.stringify({ revision })));
    const preview = await api.workflowPreview({ signal });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/workflow/preview');
    expect(fetchMock.mock.calls[0][1].signal).toBe(signal);
    await api.updateWorkflowMode('full_auto', preview.revision);
    await api.updateWorkflowControls({ paused: false, expected_revision: preview.revision });
    await api.updateWorkflowMode('manual_review');
    expect(fetchMock.mock.calls.slice(1).map(([path, init]) => [path, init.method, JSON.parse(init.body)])).toEqual([
      ['/api/workflow/mode', 'PUT', { mode: 'full_auto', expected_revision: revision }],
      ['/api/workflow/controls', 'PATCH', { paused: false, expected_revision: revision }],
      ['/api/workflow/mode', 'PUT', { mode: 'manual_review' }]
    ]);
  });
});

describe('audit retention requests', () => {
  it('keeps the preview revision and full precision of the cutoff on confirmation', async () => {
    const { signal } = new AbortController();
    const revision = 'a4257673-ad30-4236-9691-72f703297730';
    const as_of = '2026-08-19T23:59:59.123456+00:00';
    fetchMock.mockImplementation(() => respond(200, JSON.stringify({ revision, as_of })));
    const preview = await api.retentionPreview({ signal });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/audit/retention/preview');
    expect(fetchMock.mock.calls[0][1].signal).toBe(signal);
    await api.applyAuditRetention(preview);
    const [path, init] = fetchMock.mock.calls[1];
    expect(init.method).toBe('POST');
    expect(path).toBe(`/api/audit/retention/apply?expected_revision=${revision}&as_of=2026-08-19T23%3A59%3A59.123456%2B00%3A00`);
  });
});

describe('review queue requests', () => {
  const ids = ['bdf0003b-b8bc-4a40-a938-198670d88561', '41238cca-4d2a-4cf5-900d-bf02db4ebc47'];

  it('keeps the requested page, review link and cancellation signal together', async () => {
    const { signal } = new AbortController();
    fetchMock.mockImplementation(() => respond(200, '{"items":[],"offset":0,"total":0,"has_more":false}'));
    await api.reviews(100, { offset: 500, focusId: ids[0], signal });
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/reviews?status=pending&limit=100&offset=500&focus_id=${ids[0]}`);
    expect(fetchMock.mock.calls[0][1].signal).toBe(signal);
    await api.reviews();
    expect(fetchMock.mock.calls[1][0]).toBe('/api/reviews?status=pending&limit=100');
  });

  it('sends the same review IDs in both steps of page-specific cleanup', async () => {
    fetchMock.mockImplementation(() => respond(200, '{"preview_token":"snapshot"}'));
    const preview = await api.autoFixReviewPreview(2, ids);
    await api.autoFixReviewBulk(2, preview.preview_token, ids);
    const requests = fetchMock.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)]);
    expect(requests).toEqual([
      ['/api/reviews/auto-fix-preview', 'POST', { limit: 2, ids }],
      ['/api/reviews/auto-fix', 'POST', { limit: 2, ids, preview_token: 'snapshot' }]
    ]);
  });
});

it('keeps inventory cursors out of filtered exports', async () => {
  const params = { q: 'March', before_id: 93, limit: 25 };
  fetchMock.mockImplementation(() => respond(200, '{"items":[],"total":10,"next_before_id":null}'));
  await api.inventory(params);
  expect(fetchMock.mock.calls[0][0]).toBe('/api/inventory?limit=25&before_id=93&q=March');
  expect(api.inventoryExportUrl(params, 'csv')).toBe('/api/inventory/export?q=March&format=csv');
});

describe('api request error handling (#432)', () => {
  it('throws an ApiError carrying status, backend message and code', async () => {
    fetchMock.mockImplementation(() => respond(409, JSON.stringify({ error: 'already assigned', code: 'conflict' })));
    const err = await api.users().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).code).toBe('conflict');
    // Message stays the backend text so `err.message` consumers are unchanged.
    expect((err as ApiError).message).toBe('already assigned');
  });

  it('falls back to the status line for a non-JSON error body', async () => {
    fetchMock.mockImplementation(() => respond(502, '<html>bad gateway</html>', 'Bad Gateway'));
    const err = (await api.users().catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(502);
    expect(err.code).toBeUndefined();
    expect(err.message).toBe('502 Bad Gateway');
  });

  it('resolves undefined for 204 No Content and empty 200 bodies', async () => {
    fetchMock.mockReturnValueOnce(respond(204, ''));
    await expect(api.revokeApiToken('t1')).resolves.toBeUndefined();
    fetchMock.mockReturnValueOnce(respond(200, ''));
    await expect(api.logout()).resolves.toBeUndefined();
  });

  it('throws a typed ApiError instead of a SyntaxError for a non-JSON 2xx body', async () => {
    fetchMock.mockImplementation(() => respond(200, '<!doctype html><html></html>'));
    const err = (await api.users().catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect(err.status).toBe(200);
    expect(err.code).toBe(INVALID_RESPONSE_CODE);
  });

  it('treats a 401 on session endpoints as an expired session', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    fetchMock.mockImplementation(() => respond(401, JSON.stringify({ error: 'unauthorized' })));
    await expect(api.sessions()).rejects.toBeInstanceOf(ApiError);
    await expect(api.users()).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
  });

  it('does not log out on a 401 from a credential check (login, password change)', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    fetchMock.mockImplementation(() => respond(401, JSON.stringify({ error: 'invalid credentials' })));
    await expect(api.login('a', 'b')).rejects.toMatchObject({ status: 401, message: 'invalid credentials' });
    await expect(api.paperlessLogin('a', 'b')).rejects.toMatchObject({ status: 401 });
    await expect(api.changePassword('old', 'new')).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('passes an AbortSignal through so requests can be cancelled', async () => {
    fetchMock.mockImplementation((_path: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })
    );
    const controller = new AbortController();
    const pending = api.prompts({ signal: controller.signal });
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal);
    controller.abort();
    const err = await pending.catch((e: unknown) => e);
    expect(isAbortError(err)).toBe(true);
  });
});

describe('localizedErrorMessage classifies by error type (#432)', () => {
  const t = ((key: string) => `[${key}]`) as TFunction;

  it('maps 401/403 ApiErrors to the unauthorized hint', () => {
    expect(localizedErrorMessage(new ApiError('nope', 403), t)).toBe('[generic.unauthorized] nope');
  });

  it('maps gateway timeouts and fetch TypeErrors', () => {
    expect(localizedErrorMessage(new ApiError('slow', 504), t)).toBe('[generic.timeout] slow');
    expect(localizedErrorMessage(new TypeError('Failed to fetch'), t)).toBe('[generic.network_error] Failed to fetch');
  });

  it('does not guess the type from message substrings', () => {
    // A validation error that merely mentions "connect" or "403" is not a
    // network or permission failure.
    expect(localizedErrorMessage(new ApiError('cannot connect provider 403-b', 400), t)).toBe('cannot connect provider 403-b');
    expect(localizedErrorMessage(new ApiError('', 500), t)).toBe('[generic.request_failed]');
  });
});
