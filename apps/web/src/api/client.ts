// Small typed browser client for the loopback API. It centralizes the
// JSON/error handling, `cache: "no-store"` reads, abort-signal forwarding,
// query-string construction, and guarded write headers that were previously
// repeated at every call site. Endpoint paths, methods, bodies, status
// handling, and timing behavior are unchanged from the inline fetches.

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  /** The existing deck named by a refused deck-import retry, when it is active. */
  readonly deckId?: string;

  constructor(message: string, status: number, code?: string, deckId?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.deckId = deckId;
  }
}

export type ApiQueryValue = string | number | boolean | undefined | null;

export function buildApiQuery(params: Record<string, ApiQueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

async function extractResponseError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
    code?: unknown;
    deckId?: unknown;
  } | null;
  return new ApiError(
    typeof body?.error === "string" && body.error ? body.error : `Request failed (${response.status})`,
    response.status,
    typeof body?.code === "string" ? body.code : undefined,
    typeof body?.deckId === "string" ? body.deckId : undefined,
  );
}

export interface ReadApiJsonOptions {
  signal?: AbortSignal;
  params?: Record<string, ApiQueryValue>;
}

export interface WriteApiJsonOptions {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  writeToken: string;
  /** Extra same-origin headers, such as the import progress correlation id. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export const SERVICE_DOWN_MESSAGE =
  "The app's local service is not running. Restart The Infinite Archive, then try again.";
const refreshedWriteTokens = new Map<string, string>();
const serviceStateListeners = new Set<(reachable: boolean) => void>();
let serviceReachable = true;

function setServiceReachable(reachable: boolean) {
  if (serviceReachable === reachable) return;
  serviceReachable = reachable;
  for (const listener of [...serviceStateListeners]) listener(reachable);
}

/** Keeps the shell's service indicator in step with any failed or answered request. */
export function onServiceState(listener: (reachable: boolean) => void): () => void {
  serviceStateListeners.add(listener);
  return () => {
    serviceStateListeners.delete(listener);
  };
}

// Every fetch in this client goes through here so a stopped local service reads
// plainly, while aborts and timeouts stay DOMExceptions for their callers.
async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  try {
    const response = await fetch(input, init);
    setServiceReachable(true);
    return response;
  } catch (error) {
    if (error instanceof TypeError) {
      setServiceReachable(false);
      throw new TypeError(SERVICE_DOWN_MESSAGE, {
        cause: error,
      });
    }
    throw error;
  }
}

async function refreshWriteToken(signal?: AbortSignal): Promise<string | null> {
  const response = await apiFetch("/api/health", { cache: "no-store", signal });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { writeToken?: unknown } | null;
  return typeof body?.writeToken === "string" && body.writeToken ? body.writeToken : null;
}

/** Ask the service for its current write token; resolves null when it cannot be read. */
export async function requestWriteToken(): Promise<string | null> {
  return refreshWriteToken().catch(() => null);
}

export async function readApiJson<T>(path: string, options: ReadApiJsonOptions = {}): Promise<T> {
  const url = `${path}${buildApiQuery(options.params ?? {})}`;
  const response = await apiFetch(url, { cache: "no-store", signal: options.signal });
  if (!response.ok) throw await extractResponseError(response);
  return (await response.json()) as T;
}

export async function readApiText(path: string, options: { signal?: AbortSignal } = {}): Promise<string> {
  const response = await apiFetch(path, { cache: "no-store", signal: options.signal });
  if (!response.ok) throw await extractResponseError(response);
  return await response.text();
}

/** Read a CSV response and refuse a 200 that is not CSV before any caller saves it. */
export async function readApiCsv(path: string, options: { signal?: AbortSignal } = {}): Promise<Response> {
  const response = await apiFetch(path, { cache: "no-store", signal: options.signal });
  if (!response.ok) throw await extractResponseError(response);
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "text/csv") throw new Error("The local service did not return a CSV file.");
  return response;
}

export async function writeApiJson<T>(path: string, options: WriteApiJsonOptions): Promise<T> {
  // The API rejects an empty body under a JSON content type (Bad Request), so a call with no payload sends {}.
  const body = JSON.stringify(options.body ?? {});
  const send = (writeToken: string) =>
    apiFetch(path, {
      method: options.method,
      headers: {
        "content-type": "application/json",
        "x-mtg-tool-write-token": writeToken,
        ...options.headers,
      },
      body,
      signal: options.signal,
    });
  const knownFreshToken = refreshedWriteTokens.get(options.writeToken);
  let response = await send(knownFreshToken ?? options.writeToken);
  if (response.status === 403) {
    const errorBody = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: unknown } | null;
    if (errorBody?.error === "Current local write token required") {
      const freshToken = await refreshWriteToken(options.signal).catch(() => null);
      if (freshToken && freshToken !== (knownFreshToken ?? options.writeToken)) {
        refreshedWriteTokens.set(options.writeToken, freshToken);
        response = await send(freshToken);
      }
    }
  }
  if (!response.ok) throw await extractResponseError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

// Validates a wire payload against its shared runtime schema; malformed data
// is rejected instead of being cast into invented facts.
export function parseWire<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  try {
    return schema.parse(value);
  } catch {
    throw new ApiError("The local service returned an unexpected response. Reload the app and try again.", 0);
  }
}
