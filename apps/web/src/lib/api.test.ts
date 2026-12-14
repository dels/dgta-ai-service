import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { apiDelete, apiFetch, apiGet, apiPatch, apiPost, ApiError } from './api.js';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('apiFetch', () => {
  const originalCookie = document.cookie;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.cookie = originalCookie;
  });

  it('always sends credentials: include', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse(200, {}));

    await apiFetch('/api/assistants');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/assistants',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('attaches X-CSRF-Token from the dgta_csrf cookie on a POST request', async () => {
    document.cookie = 'dgta_csrf=the-csrf-token';
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse(201, {}));

    await apiFetch('/api/conversations', { method: 'POST', body: { assistantSlug: 'dgta' } });

    const [, init] = fetchMock.mock.calls[0]!;
    const headers = init!.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBe('the-csrf-token');
  });

  it('does not attach X-CSRF-Token on a GET request', async () => {
    document.cookie = 'dgta_csrf=the-csrf-token';
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse(200, {}));

    await apiFetch('/api/conversations');

    const [, init] = fetchMock.mock.calls[0]!;
    const headers = init!.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBeUndefined();
  });

  it('throws an ApiError carrying the parsed problem+json body for a non-2xx response', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(402, { type: 'about:blank', title: 'Payment Required', status: 402, detail: 'Rejected: member_budget_exceeded.' }),
    );

    await expect(apiFetch('/api/conversations/1/messages/stream', { method: 'POST', body: {} })).rejects.toMatchObject({
      status: 402,
      problem: { title: 'Payment Required', detail: 'Rejected: member_budget_exceeded.' },
    });
  });

  it('exposes Retry-After as retryAfterSeconds on a 429 ApiError', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse(429, { type: 'about:blank', title: 'Too Many Requests', status: 429 }, { 'Retry-After': '30' }),
    );

    try {
      await apiFetch('/api/conversations/1/messages/stream', { method: 'POST', body: {} });
      expect.unreachable('apiFetch should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).retryAfterSeconds).toBe(30);
    }
  });

  it('falls back to a synthesized ApiError when the error body is not valid problem+json', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('<html>Internal Server Error</html>', { status: 500 }));

    await expect(apiFetch('/api/conversations')).rejects.toMatchObject({ status: 500 });
  });
});

describe('apiGet / apiPost / apiPatch / apiDelete', () => {
  const Schema = z.object({ id: z.string(), count: z.number() });

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('apiGet parses a conforming response through the given schema', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: 'a1', count: 3 }));

    const result = await apiGet('/api/x', Schema);

    expect(result).toEqual({ id: 'a1', count: 3 });
  });

  it('apiGet rejects a response that has drifted from the expected schema (e.g. a renamed/missing field)', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(200, { id: 'a1' }));

    await expect(apiGet('/api/x', Schema)).rejects.toThrow();
  });

  it('apiPost sends the body as JSON and parses the response', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse(201, { id: 'a1', count: 0 }));

    const result = await apiPost('/api/x', { foo: 'bar' }, Schema);

    expect(result).toEqual({ id: 'a1', count: 0 });
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init!.body).toBe(JSON.stringify({ foo: 'bar' }));
  });

  it('apiPatch and apiDelete both parse their responses through the schema', async () => {
    const fetchMock = vi.mocked(fetch);
    // A fresh Response per call — a Response body can only be read once, and
    // mockResolvedValue (a single shared instance) would fail the second call.
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { id: 'a1', count: 1 })));

    expect(await apiPatch('/api/x/1', { title: 'y' }, Schema)).toEqual({ id: 'a1', count: 1 });
    expect(await apiDelete('/api/x/1', Schema)).toEqual({ id: 'a1', count: 1 });
  });
});
