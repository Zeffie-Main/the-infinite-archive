// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionScreen } from "./CollectionScreen.js";
import { COLLECTION_DISPLAY_PREFERENCES_KEY } from "./collection-display-preferences.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  readApiJson: vi.fn(),
  writeApiJson: vi.fn(),
  parseWire: vi.fn((_schema: unknown, value: unknown) => value),
}));
vi.mock("../api/client.js", () => api);

const ALPHA = "11111111-1111-4111-8111-111111111111";
const BRAVO = "22222222-2222-4222-8222-222222222222";

type Read = { collectionId: string; sort: string | null; direction: string | null; q: string | null };

function detail(collectionId: string, displayName: string) {
  return {
    collectionId,
    displayName,
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${collectionId}-snapshot`,
    previousSnapshotId: null,
    totalLots: 1,
    totalQuantity: 1,
    matchingLots: 1,
    matchingQuantity: 1,
    currentValue: { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
    offset: 0,
    limit: 60,
    items: [
      {
        lotId: `${collectionId}-lot`,
        cardName: "Fixture Card",
        setCode: "tst",
        setName: "Test Fixture Set",
        collectorNumber: "001",
        finish: "nonfoil",
        condition: "near-mint",
        language: "en",
        quantity: 1,
        printingId: "33333333-3333-4333-8333-333333333333",
      },
    ],
  };
}

function screen(collectionId: string, active: boolean, entrySignal: number) {
  return (
    <CollectionScreen
      writeToken="token"
      serviceAvailable
      browserOnline
      collectionReloadSignal={0}
      scope={{ kind: "named", collectionId }}
      active={active}
      entrySignal={entrySignal}
      onOpenLot={() => {}}
      onReplaceLot={() => {}}
      onCloseLot={() => {}}
      onBackToCollections={() => {}}
      onOverviewChanged={() => {}}
      retirementPending={false}
      onRequestRetire={() => {}}
    />
  );
}

describe("binder entry reset", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reads: Read[];

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const panel = (collectionId: string) =>
    container.querySelector(`#collection-named-${collectionId}-title`)?.closest<HTMLElement>(".collection-page") ??
    null;
  const search = (collectionId: string) =>
    panel(collectionId)?.querySelector<HTMLInputElement>('input[type="search"]') ?? null;
  const selects = (collectionId: string) => [...(panel(collectionId)?.querySelectorAll("select") ?? [])];
  const sort = (collectionId: string) => selects(collectionId)[0] ?? null;
  const direction = (collectionId: string) =>
    panel(collectionId)?.querySelector<HTMLButtonElement>(".directory-direction") ?? null;
  const directionLabel = (collectionId: string) => direction(collectionId)?.getAttribute("aria-label") ?? null;
  const toggleDirection = async (collectionId: string) => {
    const button = direction(collectionId);
    if (!button) throw new Error("no direction button");
    await act(async () => button.click());
  };
  const lastRead = (collectionId: string) =>
    [...reads].reverse().find((read) => read.collectionId === collectionId) ?? null;

  const setInput = async (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    await act(async () => {
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const pressEnter = async (collectionId: string) => {
    const input = search(collectionId);
    if (!input) throw new Error("no search input");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
  };
  const setSelect = async (select: HTMLSelectElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    await act(async () => {
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const readsFor = (collectionId: string) => reads.filter((read) => read.collectionId === collectionId);
  const mount = async (collectionId: string, entrySignal: number) => {
    await act(async () => root.render(screen(collectionId, true, entrySignal)));
    await flush();
  };
  const remount = async (collectionId: string, entrySignal: number) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(collectionId, entrySignal);
  };

  beforeEach(() => {
    reads = [];
    localStorage.clear();
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      const match = /^\/api\/collection\/named\/collections\/([^/]+)$/u.exec(url.pathname);
      if (match) {
        const collectionId = decodeURIComponent(match[1]!);
        reads.push({
          collectionId,
          sort: url.searchParams.get("sort"),
          direction: url.searchParams.get("direction"),
          q: url.searchParams.get("q"),
        });
        return detail(collectionId, collectionId === ALPHA ? "Alpha" : "Bravo");
      }
      if (url.pathname === "/api/decks") return { decks: [] };
      throw new Error(`Unexpected collection screen read: ${path}`);
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("opens a binder with price descending as its very first request", async () => {
    await act(async () => root.render(screen(ALPHA, true, 1)));
    await flush();
    expect(panel(ALPHA)).not.toBeNull();
    expect(readsFor(ALPHA)).toEqual([{ collectionId: ALPHA, sort: "price", direction: "desc", q: null }]);
    expect(sort(ALPHA)?.value).toBe("price");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
  });

  it("remembers Set ascending across leaving and returning, and keeps each binder's sort separate", async () => {
    await mount(ALPHA, 1);
    expect(readsFor(ALPHA)).toHaveLength(1);
    await setSelect(sort(ALPHA)!, "set");
    await toggleDirection(ALPHA);
    await flush();
    expect(lastRead(ALPHA)).toMatchObject({ sort: "set", direction: "asc" });

    await remount(BRAVO, 1);
    expect(readsFor(BRAVO)).toEqual([{ collectionId: BRAVO, sort: "price", direction: "desc", q: null }]);
    expect(sort(BRAVO)?.value).toBe("price");
    expect(directionLabel(BRAVO)).toBe("Sort descending");
    await setSelect(sort(BRAVO)!, "rarity");
    await toggleDirection(BRAVO);
    await flush();
    expect(lastRead(BRAVO)).toMatchObject({ sort: "rarity", direction: "asc" });

    const alphaReads = readsFor(ALPHA).length;
    await remount(ALPHA, 1);
    expect(readsFor(ALPHA)).toHaveLength(alphaReads + 1);
    expect(readsFor(ALPHA).at(-1)).toEqual({ collectionId: ALPHA, sort: "set", direction: "asc", q: null });
    expect(sort(ALPHA)?.value).toBe("set");
    expect(directionLabel(ALPHA)).toBe("Sort ascending");

    const bravoReads = readsFor(BRAVO).length;
    await remount(BRAVO, 1);
    expect(readsFor(BRAVO)).toHaveLength(bravoReads + 1);
    expect(readsFor(BRAVO).at(-1)).toEqual({ collectionId: BRAVO, sort: "rarity", direction: "asc", q: null });
    expect(sort(BRAVO)?.value).toBe("rarity");
    expect(directionLabel(BRAVO)).toBe("Sort ascending");
  });

  it("falls back to price descending without an error when the stored sort record is corrupt", async () => {
    localStorage.setItem(
      COLLECTION_DISPLAY_PREFERENCES_KEY,
      JSON.stringify({
        version: 1,
        hideOverviewValues: true,
        binderSorts: { [ALPHA]: { sort: "oracle", direction: "sideways" } },
      }),
    );
    await mount(ALPHA, 1);
    expect(readsFor(ALPHA)).toEqual([{ collectionId: ALPHA, sort: "price", direction: "desc", q: null }]);
    expect(sort(ALPHA)?.value).toBe("price");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("falls back to price descending when storage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    await mount(ALPHA, 1);
    expect(readsFor(ALPHA)).toEqual([{ collectionId: ALPHA, sort: "price", direction: "desc", q: null }]);
    expect(sort(ALPHA)?.value).toBe("price");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await setSelect(sort(ALPHA)!, "set");
    await flush();
    expect(sort(ALPHA)?.value).toBe("set");
  });

  it("resets search on a binder-list entry while keeping search and sort through tab switches and Back", async () => {
    await act(async () => root.render(screen(ALPHA, true, 1)));
    await flush();
    expect(panel(ALPHA)).not.toBeNull();
    expect(search(ALPHA)?.value).toBe("");
    expect(sort(ALPHA)?.value).toBe("price");
    expect(directionLabel(ALPHA)).toBe("Sort descending");

    // Search and sort within the visit keep working and leave A non-default.
    await setInput(search(ALPHA)!, "Fixture");
    await pressEnter(ALPHA);
    await setSelect(sort(ALPHA)!, "quantity");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
    await flush();
    expect(lastRead(ALPHA)).toMatchObject({ sort: "quantity", direction: "desc", q: "Fixture" });

    // A tab switch hides and re-shows the same visit; it must not reset or reread.
    const readsBeforeTabSwitch = reads.length;
    await act(async () => root.render(screen(ALPHA, false, 1)));
    await act(async () => root.render(screen(ALPHA, true, 1)));
    await flush();
    expect(search(ALPHA)?.value).toBe("Fixture");
    expect(sort(ALPHA)?.value).toBe("quantity");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
    expect(reads.length).toBe(readsBeforeTabSwitch);

    // Enter B from the binder list: a fresh binder starts empty and price descending.
    await act(async () =>
      root.render(
        <>
          {screen(ALPHA, false, 1)}
          {screen(BRAVO, true, 1)}
        </>,
      ),
    );
    await flush();
    expect(search(BRAVO)?.value).toBe("");
    expect(sort(BRAVO)?.value).toBe("price");
    expect(directionLabel(BRAVO)).toBe("Sort descending");
    expect(lastRead(BRAVO)).toMatchObject({ sort: "price", direction: "desc", q: null });

    // Browser Back to A is not a binder-list entry: keep this visit's search/sort.
    const readsBeforeBack = reads.length;
    await act(async () =>
      root.render(
        <>
          {screen(ALPHA, true, 1)}
          {screen(BRAVO, false, 1)}
        </>,
      ),
    );
    await flush();
    expect(search(ALPHA)?.value).toBe("Fixture");
    expect(sort(ALPHA)?.value).toBe("quantity");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
    expect(reads.length).toBe(readsBeforeBack);

    // A binder-list entry starts a fresh visit: empty search, remembered sort, reread.
    const readsBeforeEntry = reads.length;
    await act(async () =>
      root.render(
        <>
          {screen(ALPHA, true, 2)}
          {screen(BRAVO, false, 1)}
        </>,
      ),
    );
    await flush();
    expect(search(ALPHA)?.value).toBe("");
    expect(sort(ALPHA)?.value).toBe("quantity");
    expect(directionLabel(ALPHA)).toBe("Sort descending");
    expect(reads.length).toBeGreaterThan(readsBeforeEntry);
    expect(lastRead(ALPHA)).toMatchObject({ sort: "quantity", direction: "desc", q: null });
  });

  it("waits for a running search before it loads the next batch", async () => {
    let observe: (() => void) | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          observe = () =>
            callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        observe() {}
        disconnect() {
          observe = undefined;
        }
      },
    );
    const answers: { offset: string | null; q: string | null; answer: (value: unknown) => void }[] = [];
    api.readApiJson.mockImplementation((path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      if (url.pathname === "/api/decks") return Promise.resolve({ decks: [] });
      return new Promise((answer) =>
        answers.push({ offset: url.searchParams.get("offset"), q: url.searchParams.get("q"), answer }),
      );
    });
    try {
      await mount(ALPHA, 1);
      answers[0]!.answer({ ...detail(ALPHA, "Alpha"), totalLots: 200, matchingLots: 200 });
      await flush();
      await act(async () => observe!());
      expect(answers.at(-1)).toMatchObject({ offset: "1", q: null });

      await setInput(search(ALPHA)!, "delver");
      await pressEnter(ALPHA);
      await flush();
      expect(answers.at(-1)).toMatchObject({ offset: "0", q: "delver" });
      expect(observe).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
