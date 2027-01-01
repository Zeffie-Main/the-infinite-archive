import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreconDetail, PreconFactsResponse, PreconListItem } from "@mtg-tool/shared";
import { fetchPreconDetail, fetchPreconFacts, fetchPreconList, PreconCache, preconCache } from "./precon-cache.js";

const list = (name: string) => [{ id: name }] as PreconListItem[];

afterEach(() => vi.unstubAllGlobals());

describe("precon session cache", () => {
  it("serves stale data while revalidation updates it", async () => {
    const cache = new PreconCache();
    cache.setIdentity("first");
    await cache.refresh("list", "", async () => list("old"));
    let finish!: (value: PreconListItem[]) => void;
    const pending = cache.refresh(
      "list",
      "",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    expect(cache.get("list")).toEqual(list("old"));
    finish(list("new"));
    await pending;
    expect(cache.get("list")).toEqual(list("new"));
  });

  it("retains cached data when revalidation fails", async () => {
    const cache = new PreconCache();
    cache.setIdentity("first");
    await cache.refresh("list", "", async () => list("old"));
    await expect(
      cache.refresh("list", "", async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(cache.get("list")).toEqual(list("old"));
  });

  it("clears values on catalog change and rejects an old in-flight response", async () => {
    const cache = new PreconCache();
    cache.setIdentity("first");
    await cache.refresh("list", "", async () => list("old"));
    let finish!: (value: PreconListItem[]) => void;
    const pending = cache.refresh(
      "list",
      "",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    cache.setIdentity("second");
    expect(cache.get("list")).toBeUndefined();
    finish(list("stale"));
    await expect(pending).rejects.toThrow("Catalog changed");
    expect(cache.get("list")).toBeUndefined();
  });
});

describe("precon catalog identity", () => {
  it("re-checks on list navigation and reuses the session identity for detail and facts", async () => {
    preconCache.setIdentity("session-a");
    const statusReads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/catalog/status") {
          statusReads.push(url);
          return Response.json({ active: { snapshotId: "session-a" } });
        }
        return url.endsWith("/facts")
          ? Response.json({ entries: [], facts: [] })
          : url === "/api/precons"
            ? Response.json({ precons: list("sample") })
            : Response.json({ id: "sample" } as PreconDetail);
      }),
    );

    await fetchPreconDetail("sample");
    await fetchPreconFacts("sample");
    expect(statusReads).toHaveLength(0);

    await fetchPreconList();
    expect(statusReads).toHaveLength(1);

    await fetchPreconDetail("sample");
    await fetchPreconFacts("sample");
    expect(statusReads).toHaveLength(1);

    await fetchPreconList();
    expect(statusReads).toHaveLength(2);
  });

  it("a changed snapshot still clears the session cache", async () => {
    preconCache.setIdentity("session-a");
    await preconCache.refresh("detail", "sample", async () => ({ id: "sample" }) as PreconDetail);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        return url === "/api/catalog/status"
          ? Response.json({ active: { snapshotId: "session-b" } })
          : Response.json({ precons: list("sample") });
      }),
    );

    await fetchPreconList();

    expect(preconCache.get("detail", "sample")).toBeUndefined();
    expect(preconCache.get("list")).toEqual(list("sample"));
  });

  it("shares one in-flight facts read for the same precon", async () => {
    preconCache.setIdentity("concurrent-read");
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) =>
      String(input) === "/api/catalog/status"
        ? Promise.resolve(Response.json({ active: { snapshotId: "concurrent-read" } }))
        : new Promise<Response>((resolve) => {
            finish = resolve;
          }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = fetchPreconFacts("shared");
    const second = fetchPreconFacts("shared");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    finish(Response.json({ entries: [], facts: [], tokens: [] }));
    const [left, right] = await Promise.all([first, second]);
    expect(left).toEqual({ entries: [], facts: [], tokens: [] });
    expect(right).toEqual(left);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("removes a failed read so a retry works", async () => {
    preconCache.setIdentity("retry-read");
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/catalog/status") {
          return Response.json({ active: { snapshotId: "retry-read" } });
        }
        attempts += 1;
        return attempts === 1
          ? Response.json({ error: "offline" }, { status: 500 })
          : Response.json({ entries: [], facts: [], tokens: [] });
      }),
    );

    await expect(fetchPreconFacts("retry")).rejects.toThrow("offline");
    expect(await fetchPreconFacts("retry")).toEqual({ entries: [], facts: [], tokens: [] });
    expect(attempts).toBe(2);
  });

  it("starts a new read on refresh and keeps the newer read's in-flight entry", async () => {
    preconCache.setIdentity("refresh-read");
    const pending: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) =>
      String(input) === "/api/catalog/status"
        ? Promise.resolve(Response.json({ active: { snapshotId: "refresh-read" } }))
        : new Promise<Response>((resolve) => {
            pending.push(resolve);
          }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const factsReads = () =>
      fetchMock.mock.calls.filter(([input]) => String(input) === "/api/precons/sample/facts").length;
    const first = fetchPreconFacts("sample");
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const refreshed = fetchPreconFacts("sample", true);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[0]!(Response.json({ entries: [], facts: [], tokens: [], marker: "old" }));
    await expect(first).resolves.toMatchObject({ marker: "old" });
    const joined = fetchPreconFacts("sample");
    expect(pending).toHaveLength(2);
    expect(factsReads()).toBe(2);
    pending[1]!(Response.json({ entries: [], facts: [], tokens: [], marker: "new" }));
    expect(await refreshed).toMatchObject({ marker: "new" });
    expect(await joined).toMatchObject({ marker: "new" });
    expect(factsReads()).toBe(2);
  });

  it("drops an in-flight read and replaces previews when the identity changes", async () => {
    const cache = new PreconCache();
    cache.setIdentity("first");
    const oldPreviews = cache.previews;
    oldPreviews.set("sample", []);
    let finishFirst!: (value: PreconFactsResponse) => void;
    const firstRead = cache.read(
      "facts",
      "sample",
      () =>
        new Promise<PreconFactsResponse>((resolve) => {
          finishFirst = resolve;
        }),
    );
    cache.setIdentity("second");
    expect(cache.previews).not.toBe(oldPreviews);
    expect(cache.previews.size).toBe(0);

    let loads = 0;
    let finishSecond!: (value: PreconFactsResponse) => void;
    const secondRead = cache.read("facts", "sample", () => {
      loads += 1;
      return new Promise<PreconFactsResponse>((resolve) => {
        finishSecond = resolve;
      });
    });
    expect(loads).toBe(1);
    finishFirst({ entries: [], facts: [], tokens: [] });
    await expect(firstRead).rejects.toThrow("Catalog changed");
    const joined = cache.read("facts", "sample", async () => {
      loads += 1;
      return { entries: [], facts: [], tokens: [] };
    });
    expect(loads).toBe(1);
    finishSecond({ entries: [], facts: [], tokens: [] });
    expect(await secondRead).toEqual({ entries: [], facts: [], tokens: [] });
    expect(await joined).toEqual({ entries: [], facts: [], tokens: [] });
  });
});
