import { ProblemDetailsSchema, type ProblemDetails } from '@dgta/shared';
import type { z } from 'zod';

/** Non-httpOnly cookie carrying the CSRF token — see apps/api/src/middleware/session.ts (Task 6). Mirrored here, not imported, since apps/web has no dependency on apps/api's source. */
const CSRF_COOKIE_NAME = 'dgta_csrf';
const CSRF_HEADER_NAME = 'X-CSRF-Token';

/**
 * Thrown by every helper below for a non-2xx response. Always carries a
 * parsed `ProblemDetails` body (falling back to a synthesized one if the
 * server ever returns something that isn't `application/problem+json` —
 * never lets a raw, unparsed error reach calling code silently).
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly problem: ProblemDetails,
    public readonly retryAfterSeconds?: number,
  ) {
    super(problem.detail ?? problem.title);
    this.name = 'ApiError';
  }
}

function readCsrfCookie(): string | undefined {
  const match = document.cookie
    .split('; ')
    .find((entry) => entry.startsWith(`${CSRF_COOKIE_NAME}=`));
  return match ? decodeURIComponent(match.slice(CSRF_COOKIE_NAME.length + 1)) : undefined;
}

async function buildApiError(res: Response): Promise<ApiError> {
  let problem: ProblemDetails;
  try {
    const body: unknown = await res.json();
    problem = ProblemDetailsSchema.parse(body);
  } catch {
    problem = { type: 'about:blank', title: res.statusText || 'Error', status: res.status };
  }
  const retryAfterHeader = res.headers.get('Retry-After');
  const retryAfterSeconds = retryAfterHeader !== null ? Number(retryAfterHeader) : undefined;
  return new ApiError(
    res.status,
    problem,
    retryAfterSeconds !== undefined && !Number.isNaN(retryAfterSeconds) ? retryAfterSeconds : undefined,
  );
}

export interface ApiFetchOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

/**
 * The one place every request to apps/api goes through. Always
 * `credentials: 'include'` (session cookie); always attaches the CSRF
 * header read from the non-httpOnly `dgta_csrf` cookie for any
 * non-`GET`/`HEAD` request — mirrors apps/api's `csrfProtection` middleware
 * exactly (Task 6).
 */
export async function apiFetch(path: string, options: ApiFetchOptions = {}): Promise<Response> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (method !== 'GET') {
    const csrfToken = readCsrfCookie();
    if (csrfToken) {
      headers[CSRF_HEADER_NAME] = csrfToken;
    }
  }

  const res = await fetch(path, {
    method,
    headers,
    credentials: 'include',
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!res.ok) {
    throw await buildApiError(res);
  }
  return res;
}

async function parseBody<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
  if (res.status === 204) {
    return schema.parse(undefined);
  }
  const body: unknown = await res.json();
  return schema.parse(body);
}

/** GETs `path` and validates the response body against `schema` — never trusts an unvalidated server response, even "our own" server (catches client/server drift immediately in dev, see Task 13's brief). */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const res = await apiFetch(path, { method: 'GET', ...(signal ? { signal } : {}) });
  return parseBody(res, schema);
}

export async function apiPost<T>(path: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const res = await apiFetch(path, { method: 'POST', body, ...(signal ? { signal } : {}) });
  return parseBody(res, schema);
}

export async function apiPatch<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
  const res = await apiFetch(path, { method: 'PATCH', body });
  return parseBody(res, schema);
}

export async function apiDelete<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const res = await apiFetch(path, { method: 'DELETE' });
  return parseBody(res, schema);
}
