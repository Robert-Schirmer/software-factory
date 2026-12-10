/** Minimal JSON-over-HTTP helper shared by the integration clients. */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  override name = 'HttpError';

  constructor(
    readonly service: string,
    readonly status: number,
    readonly path: string,
    readonly detail: string,
  ) {
    super(`${service} ${path} failed: HTTP ${status}${detail ? ` (${detail})` : ''}`);
  }
}

/**
 * GETs JSON. Error messages include the service, path and a short excerpt of the
 * response body, but never request headers, so tokens can't leak into logs.
 */
export async function getJson<T>(
  fetchImpl: FetchLike,
  service: string,
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
): Promise<T> {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new HttpError(service, response.status, path, body.slice(0, 200));
  }
  return (await response.json()) as T;
}

/** POSTs JSON and returns the JSON response. Same error handling as getJson. */
export async function postJson<T>(
  fetchImpl: FetchLike,
  service: string,
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<T> {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new HttpError(service, response.status, path, text.slice(0, 200));
  }
  return (await response.json()) as T;
}

/** GETs a raw text body (e.g. a repository file). */
export async function getText(
  fetchImpl: FetchLike,
  service: string,
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
): Promise<string> {
  const response = await fetchImpl(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new HttpError(service, response.status, path, text.slice(0, 200));
  }
  return response.text();
}

/** PUTs JSON and returns the JSON response. Same error handling as getJson. */
export async function putJson<T>(
  fetchImpl: FetchLike,
  service: string,
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<T> {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new HttpError(service, response.status, path, text.slice(0, 200));
  }
  return (await response.json()) as T;
}
