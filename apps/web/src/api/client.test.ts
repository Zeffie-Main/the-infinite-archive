import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  buildApiQuery,
  onServiceState,
  readApiCsv,
  readApiJson,
  readApiText,
  requestWriteToken,
  writeApiJson,
} from "./client.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("buildApiQuery", () => {
  it("encodes values and skips empty ones", () => {
    expect(buildApiQuery({ q: "sol ring", limit: 12, groupPrintings: true, missing: undefined, none: null })).toBe(
      "?q=sol+ring&limit=12&groupPrintings=true",
    );
    expect(buildApiQuery({})).toBe("");
  });
});

describe("readApiJson", () => {
  it("resolves parsed JSON, sends no-store, and appends the query string", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ decks: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(readApiJson<{ decks: never[] }>("/api/decks")).resolves.toEqual({ decks: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/decks", { cache: "no-store", signal: undefined });

    fetchMock.mockClear();
    await readApiJson("/api/cards/search", { params: { q: "sol", limit: 10 } });
    expect(fetchMock).toHaveBeenCalledWith("/api/cards/search?q=sol&limit=10", {
      cache: "no-store",
      signal: undefined,
    });
  });

  it("extracts the server error field from a JSON error response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "Catalog unavailable", code: "catalog-unavailable" }, 503)),
    );
    await expect(readApiJson("/api/cards/directory")).rejects.toMatchObject({
      name: "ApiError",
      message: "Catalog unavailable",
      code: "catalog-unavailable",
      status: 503,
    });
  });

  it("falls back to a status message when the error body is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    await expect(readApiJson("/api/decks")).rejects.toMatchObject({
      name: "ApiError",
      message: "Request failed (500)",
      status: 500,
    });
  });

  it("forwards aborted requests as abort errors without wrapping", async () => {
    const controller = new AbortController();
    const abortError = new DOMException("The operation was aborted.", "AbortError");
    const states: boolean[] = [];
    const unsubscribe = onServiceState((reachable) => states.push(reachable));
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) => {
          expect(init?.signal).toBe(controller.signal);
          return Promise.reject(abortError);
        }),
      );
      await expect(readApiJson("/api/cards/directory", { signal: controller.signal })).rejects.toBe(abortError);
      expect(states).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it("maps a stopped service TypeError plainly and notifies listeners once per state change", async () => {
    let failing = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (failing) throw new TypeError("Failed to fetch");
        return jsonResponse({ ok: true });
      }),
    );
    await readApiJson("/api/health");
    const states: boolean[] = [];
    const unsubscribe = onServiceState((reachable) => states.push(reachable));
    try {
      failing = true;
      const error = await readApiJson("/api/health").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(error).toMatchObject({
        message: "The app's local service is not running. Restart The Infinite Archive, then try again.",
      });
      expect((error as TypeError).cause).toBeInstanceOf(TypeError);
      await expect(readApiJson("/api/health")).rejects.toBeInstanceOf(TypeError);
      expect(states).toEqual([false]);
      failing = false;
      await expect(readApiJson("/api/health")).resolves.toEqual({ ok: true });
      await expect(readApiJson("/api/health")).resolves.toEqual({ ok: true });
      expect(states).toEqual([false, true]);
    } finally {
      unsubscribe();
    }
  });

  it("requests the write token from health and returns null when it is unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ writeToken: "fresh-token" })),
    );
    await expect(requestWriteToken()).resolves.toBe("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    await expect(requestWriteToken()).resolves.toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(requestWriteToken()).resolves.toBeNull();
  });
});

describe("writeApiJson", () => {
  it("sends guarded JSON write headers and the stringified body", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ document: {} }));
    vi.stubGlobal("fetch", fetchMock);
    await writeApiJson("/api/decks/abc/versions", {
      method: "POST",
      body: { document: { version: { revision: 2 } }, expectedActiveVersionId: "v1" },
      writeToken: "token-123",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/decks/abc/versions");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "content-type": "application/json",
      "x-mtg-tool-write-token": "token-123",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      document: { version: { revision: 2 } },
      expectedActiveVersionId: "v1",
    });
  });

  it("sends an empty JSON object when a write has no payload", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ deckId: "d1" }));
    vi.stubGlobal("fetch", fetchMock);
    await writeApiJson("/api/precons/p1/copy", { method: "POST", writeToken: "t" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBe("{}");
  });

  it("treats 204 responses as successful without a body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    await expect(
      writeApiJson("/api/decks/abc", { method: "DELETE", body: { expectedActiveVersionId: "v1" }, writeToken: "t" }),
    ).resolves.toBeUndefined();
  });

  it("surfaces write conflicts with their status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: "Deck changed after it was read; refresh before applying a new version" }, 409),
      ),
    );
    await expect(
      writeApiJson("/api/decks/abc/versions", { method: "POST", body: {}, writeToken: "t" }),
    ).rejects.toMatchObject({
      message: "Deck changed after it was read; refresh before applying a new version",
      status: 409,
    });
  });

  it("keeps the active deck id from a refused deck-import retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            error: "This import already created the deck 'Fixture'. Open it from Decks, or start a new import.",
            code: "deck-import-id-used",
            deckId: "10000000-0000-4000-8000-000000000001",
          },
          409,
        ),
      ),
    );
    await expect(
      writeApiJson("/api/decks/import/file/apply", { method: "POST", body: {}, writeToken: "t" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "deck-import-id-used",
      deckId: "10000000-0000-4000-8000-000000000001",
    });
  });

  it("refreshes a process-rotated write token once and retries the same guarded request", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/health") return jsonResponse({ writeToken: "fresh-token" });
      const token = new Headers(init?.headers).get("x-mtg-tool-write-token");
      if (token === "expired-token-b6-2") return jsonResponse({ error: "Current local write token required" }, 403);
      return jsonResponse({ document: { ok: true } });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      writeApiJson<{ document: { ok: boolean } }>("/api/decks/deck-b6-2/versions", {
        method: "POST",
        body: { expectedActiveVersionId: "head-1", document: { version: { revision: 2 } } },
        writeToken: "expired-token-b6-2",
      }),
    ).resolves.toEqual({ document: { ok: true } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/decks/deck-b6-2/versions",
      "/api/health",
      "/api/decks/deck-b6-2/versions",
    ]);
    expect(
      new Headers((fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].headers).get(
        "x-mtg-tool-write-token",
      ),
    ).toBe("fresh-token");
  });
});

describe("readApiText", () => {
  it("returns plain text with no-store caching", async () => {
    const fetchMock = vi.fn(async () => new Response("1 Sol Ring", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(readApiText("/api/decks/abc/export/manabox.txt")).resolves.toBe("1 Sol Ring");
    expect(fetchMock).toHaveBeenCalledWith("/api/decks/abc/export/manabox.txt", {
      cache: "no-store",
      signal: undefined,
    });
  });

  it("throws ApiError for failed exports", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 404 })),
    );
    await expect(readApiText("/api/decks/abc/export/manabox.txt")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("readApiCsv", () => {
  it("returns a CSV response with no-store caching", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("name,quantity", { status: 200, headers: { "content-type": "text/csv; charset=utf-8" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await readApiCsv("/api/collection/named/collections/export.csv");
    await expect(response.text()).resolves.toBe("name,quantity");
    expect(fetchMock).toHaveBeenCalledWith("/api/collection/named/collections/export.csv", {
      cache: "no-store",
      signal: undefined,
    });
  });

  it("refuses a 200 that is not CSV", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response("<html>not a csv</html>", { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    await expect(readApiCsv("/api/decks/abc/export/deck.csv")).rejects.toThrow(
      "The local service did not return a CSV file.",
    );
  });

  it("refuses a media type that only starts with text/csv", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "text/csv+json" } })),
    );
    await expect(readApiCsv("/api/decks/abc/export/deck.csv")).rejects.toThrow(
      "The local service did not return a CSV file.",
    );
  });

  it("uses the shared non-JSON fallback for a failed export", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500, headers: { "content-type": "text/html" } })),
    );
    await expect(readApiCsv("/api/decks/abc/export/deck.csv")).rejects.toMatchObject({
      name: "ApiError",
      message: "Request failed (500)",
      status: 500,
    });
  });
});

// Keep the original fetch reference alive for any test-order interactions.
void originalFetch;
