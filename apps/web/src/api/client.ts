/**
 * Thin fetch wrapper for the Worker API. The session is an HttpOnly cookie
 * on the same origin (ADR 0005), so there is no token handling here.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`API ${status}: ${code}`);
    this.name = 'ApiError';
  }
}

export const isUnauthorized = (error: unknown) => error instanceof ApiError && error.status === 401;

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    credentials: 'same-origin',
    ...(init.signal ? { signal: init.signal } : {}),
    headers: init.body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (res.status === 204) return undefined as T;
  let body: unknown = undefined;
  try {
    body = await res.json();
  } catch {
    // Non-JSON error page; the status is enough.
  }
  if (!res.ok) {
    const code =
      typeof body === 'object' && body !== null && 'error' in body
        ? String((body as { error: unknown }).error)
        : 'error';
    throw new ApiError(res.status, code);
  }
  return body as T;
}

/** A client-generated operation id (architecture §7). */
export const newOpId = () => crypto.randomUUID();
