// @vitest-environment happy-dom
import type { NamedCollectionSummary } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  carryOverBinderPresentations,
  loadBinderPresentation,
  removeBinderPresentation,
  removeConfirmedBinderPresentation,
} from "./binder-presentation.js";

const collectionId = "22222222-2222-4222-8222-222222222222";
const cover = "/api/images/20000000-0000-4000-8000-000000000001/-1/normal";
const key = `mtg-tool.binder-presentation.${collectionId}`;

function summary(overrides: Partial<NamedCollectionSummary> = {}): NamedCollectionSummary {
  return {
    collectionId,
    displayName: "Binder",
    accentColor: null,
    coverImage: null,
    kind: "manual",
    activeSnapshotId: null,
    totalLots: 0,
    totalQuantity: 0,
    currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
    ...overrides,
  };
}

function store(color: string, image: string | null) {
  window.localStorage.setItem(key, JSON.stringify({ color, image }));
}

function patchResponse(accentColor: string | null, coverImage: string | null) {
  return new Response(JSON.stringify({ collectionId, displayName: "Binder", accentColor, coverImage }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("binder presentation", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it("reads a leftover palette colour and the guarded local image route", () => {
    store("#03A9F4", cover);
    expect(loadBinderPresentation(collectionId)).toEqual({ color: "#03A9F4", image: cover });
  });

  it("reads the derived colour an old binder kept when only its cover was saved", () => {
    store("hsl(210 60% 52%)", null);
    expect(loadBinderPresentation(collectionId)).toEqual({ color: "hsl(210 60% 52%)", image: null });
  });

  it("rejects a malformed colour instead of inventing one", () => {
    window.localStorage.setItem(key, JSON.stringify({ color: "red" }));
    expect(loadBinderPresentation(collectionId)).toBeNull();
  });

  it("moves a leftover value into a binder the API reported as empty, then removes it", async () => {
    store("#03A9F4", cover);
    const fetchMock = vi.fn(async () => patchResponse("#03A9F4", cover));
    vi.stubGlobal("fetch", fetchMock);
    const [carried] = await carryOverBinderPresentations([summary()], "token");
    expect(carried).toMatchObject({ accentColor: "#03A9F4", coverImage: cover });
    expect(window.localStorage.getItem(key)).toBeNull();
    const body = JSON.parse(
      String((fetchMock.mock.calls[0] as unknown as [string, RequestInit] | undefined)?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      displayName: "Binder",
      expectedDisplayName: "Binder",
      expectedAccentColor: null,
      expectedCoverImage: null,
      accentColor: "#03A9F4",
      coverImage: cover,
    });
  });

  it("never overwrites a stored value and only fills the missing field", async () => {
    store("#03A9F4", cover);
    const fetchMock = vi.fn(async () => patchResponse("#F44336", cover));
    vi.stubGlobal("fetch", fetchMock);
    const [carried] = await carryOverBinderPresentations([summary({ accentColor: "#F44336" })], "token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      String((fetchMock.mock.calls[0] as unknown as [string, RequestInit] | undefined)?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).not.toHaveProperty("accentColor");
    expect(body.coverImage).toBe(cover);
    expect(carried).toMatchObject({ accentColor: "#F44336", coverImage: cover });
    // The cover was confirmed; the unconfirmed local accent is kept, not deleted.
    expect(JSON.parse(window.localStorage.getItem(key) ?? "null")).toEqual({ color: "#03A9F4", image: null });
  });

  it("removes only a matching stored cover and keeps the unconfirmed local accent", async () => {
    store("#03A9F4", cover);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await carryOverBinderPresentations([summary({ accentColor: "#F44336", coverImage: cover })], "token");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(key) ?? "null")).toEqual({ color: "#03A9F4", image: null });
  });

  it("keeps the local value when the guarded write fails so the next load retries", async () => {
    store("#03A9F4", cover);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "nope" }), { status: 503 })),
    );
    const [unchanged] = await carryOverBinderPresentations([summary()], "token");
    expect(unchanged).toMatchObject({ accentColor: null, coverImage: null });
    expect(window.localStorage.getItem(key)).not.toBeNull();
  });

  it("keeps the value on a pre-facet store, then carries it once after the upgrade", async () => {
    store("#03A9F4", cover);
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? new Response(JSON.stringify({ error: "upgrade required", code: "binder-presentation-upgrade-required" }), {
            status: 503,
          })
        : patchResponse("#03A9F4", cover);
    });
    vi.stubGlobal("fetch", fetchMock);
    const [beforeUpgrade] = await carryOverBinderPresentations([summary()], "token");
    expect(beforeUpgrade).toMatchObject({ accentColor: null, coverImage: null });
    expect(window.localStorage.getItem(key)).not.toBeNull();

    const [afterUpgrade] = await carryOverBinderPresentations([summary()], "token");
    expect(afterUpgrade).toMatchObject({ accentColor: "#03A9F4", coverImage: cover });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("keeps an unrepresentable local cover visible instead of deleting it", async () => {
    store("#123456", "data:image/png;base64,AAAA");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await carryOverBinderPresentations([summary()], "token");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(key) ?? "null")).toEqual({
      color: "#123456",
      image: "data:image/png;base64,AAAA",
    });
    expect(loadBinderPresentation("22222222-2222-4222-8222-222222222222")?.image).toBe("data:image/png;base64,AAAA");
  });

  it("a confirmed write removes the confirmed fields, including a cleared cover", () => {
    store("#03A9F4", cover);
    removeConfirmedBinderPresentation(collectionId, { accentColor: "#03A9F4", coverImage: null }, { coverImage: true });
    expect(window.localStorage.getItem(key)).toBeNull();

    store("#03A9F4", cover);
    removeConfirmedBinderPresentation(collectionId, { coverImage: null }, { coverImage: true });
    expect(JSON.parse(window.localStorage.getItem(key) ?? "null")).toEqual({ color: "#03A9F4", image: null });

    store("#03A9F4", "data:image/png;base64,AAAA");
    removeConfirmedBinderPresentation(collectionId, { accentColor: "#4CAF50" }, { accentColor: true });
    expect(JSON.parse(window.localStorage.getItem(key) ?? "null")).toEqual({
      color: "#4CAF50",
      image: "data:image/png;base64,AAAA",
    });

    removeBinderPresentation(collectionId);
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("keeps a differing local accent when the server echoed a different value", () => {
    store("#F44336", null);
    removeConfirmedBinderPresentation(collectionId, { accentColor: "#03A9F4", coverImage: null });
    expect(JSON.parse(window.localStorage.getItem(key) ?? "null")).toEqual({ color: "#F44336", image: null });
  });

  it("keeps the local value when another tab changed the presentation first", async () => {
    store("#03A9F4", cover);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "changed", code: "binder-presentation-stale" }), { status: 409 }),
      ),
    );
    const [unchanged] = await carryOverBinderPresentations([summary()], "token");
    expect(unchanged).toMatchObject({ accentColor: null, coverImage: null });
    expect(window.localStorage.getItem(key)).not.toBeNull();
  });
});
