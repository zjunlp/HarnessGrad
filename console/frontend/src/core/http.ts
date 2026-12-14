export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly payload: unknown,
  ) {
    super(`Console request failed (HTTP ${status})`);
    this.name = 'ApiError';
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Accept', 'application/json');
  const response = await fetch(path, { ...init, headers });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new ApiError(response.status, null);
  }
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload as T;
}

export function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  return requestJson<T>(path, { ...init, method: 'GET' });
}

export function postJson<T>(path: string, body: unknown, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Content-Type', 'application/json');
  return requestJson<T>(path, { ...init, method: 'POST', headers, body: JSON.stringify(body) });
}
