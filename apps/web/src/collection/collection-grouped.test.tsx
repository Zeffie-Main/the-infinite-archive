// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionCopiesDialog } from "./collection-copies-dialog.js";
import { CollectionScreen } from "./CollectionScreen.js";
import { COLLECTION_DISPLAY_PREFERENCES_KEY, loadBinderGroupPrintings } from "./collection-display-preferences.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const api = vi.hoisted(() => ({
  readApiJson: vi.fn(),
  readApiCsv: vi.fn(),
  writeApiJson: vi.fn(),
  parseWire: vi.fn((_schema: unknown, value: unknown) => value),
  ApiError: class ApiError extends Error {
    status = 0;
  },
}));
vi.mock("../api/client.js", () => api);

const ALPHA = "11111111-1111-4111-8111-111111111111";
const TRADES = "22222222-2222-4222-8222-222222222222";
const ORACLE = "10000000-0000-4000-8000-000000000001";
const PRINTING_A = "20000000-0000-4000-8000-000000000001";
const PRINTING_B = "20000000-0000-4000-8000-000000000002";
const LOT_A = "33333333-3333-4333-8333-333333333331";
const LOT_B = "33333333-3333-4333-8333-333333333332";

function copy(lotId: string, quantity: number, overrides: Record<string, unknown> = {}) {
  return {
    lotId,
    oracleId: ORACLE,
    cardName: "Fixture Dawn",
    setCode: "tst",
    setName: "Test Fixture Set",
    collectorNumber: lotId === LOT_A ? "001" : "002a",
    finish: lotId === LOT_A ? "foil" : "nonfoil",
    condition: "near_mint",
    language: "en",
    quantity,
    printingId: lotId === LOT_A ? PRINTING_A : PRINTING_B,
    signed: null,
    proxy: null,
    altered: null,
    misprint: null,
    comparisonPrice: { state: "missing" },
    ...overrides,
  };
}

const groupedItem = {
  ...copy(LOT_A, 1),
  group: { lots: 2, versions: 2, quantity: 3, pricedQuantity: 2, value: "12.50" },
};

function setProgress(setCode: string, setName: string) {
  return {
    setCode,
    setName,
    releasedAt: { state: "unknown", reason: "not-in-source" },
    totalCards: 10,
    ownedCards: 1,
    completionPercent: 10,
  };
}

function detailPage({
  items,
  matchingLots = items.length,
  matchingCards,
}: {
  items: unknown[];
  matchingLots?: number;
  matchingCards?: number;
}) {
  return {
    collectionId: ALPHA,
    displayName: "Alpha",
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${ALPHA}-snapshot`,
    previousSnapshotId: null,
    totalLots: 2,
    totalQuantity: 3,
    matchingLots,
    matchingQuantity: 3,
    ...(matchingCards === undefined ? {} : { matchingCards }),
    currentValue: { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
    offset: 0,
    limit: 60,
    items,
  };
}

function overview(collectionId: string, displayName: string) {
  return {
    collectionId,
    displayName,
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${collectionId}-snapshot`,
    totalLots: 1,
    totalQuantity: 1,
    currentValue: { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
  };
}

function defaultRead(path: string) {
  const url = new URL(path, "http://127.0.0.1");
  if (url.pathname.endsWith("/lifecycle")) {
    return { collectionId: ALPHA, displayName: "Alpha", activeSnapshotId: `${ALPHA}-snapshot` };
  }
  if (url.pathname === "/api/decks") return { decks: [] };
  if (url.pathname === "/api/collection/named/collections") {
    return { state: "available", collections: [overview(ALPHA, "Alpha"), overview(TRADES, "Trades")] };
  }
  if (url.pathname === `/api/collection/named/collections/${ALPHA}`) {
    if (url.searchParams.get("card")) return detailPage({ items: [copy(LOT_A, 1), copy(LOT_B, 2)], matchingLots: 2 });
    if (url.searchParams.get("group") === "card") {
      return detailPage({ items: [groupedItem], matchingLots: 2, matchingCards: 1 });
    }
    return detailPage({ items: [copy(LOT_A, 1), copy(LOT_B, 2)], matchingLots: 2 });
  }
  if (url.pathname.startsWith(`/api/collection/named/collections/${ALPHA}/lots/`)) {
    const lotId = decodeURIComponent(url.pathname.split("/").at(-1)!);
    return { item: copy(lotId === LOT_B ? LOT_B : LOT_A, 1), collectionId: ALPHA };
  }
  throw new Error(`Unexpected collection screen read: ${path}`);
}

function transferResult(path: string, options: { body?: unknown } | undefined) {
  const body = (options?.body ?? {}) as { action: string; quantity: number; target?: { collectionId: string } };
  const lotId = decodeURIComponent(new URL(path, "http://127.0.0.1").pathname.split("/").at(-2)!);
  return {
    action: body.action,
    collectionId: ALPHA,
    lotId,
    quantity: body.quantity,
    snapshotId: `${ALPHA}-next`,
    remainingLotId: null,
    target:
      body.action === "remove"
        ? null
        : { collectionId: body.target?.collectionId ?? TRADES, snapshotId: `${TRADES}-next`, lotId: "joined-lot" },
  };
}

function screen() {
  return (
    <CollectionScreen
      writeToken="token"
      serviceAvailable
      browserOnline
      collectionReloadSignal={0}
      scope={{ kind: "named", collectionId: ALPHA }}
      active
      entrySignal={1}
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

describe("grouped binders and their copies box (#2063)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reads: URL[];

  const flush = () =>
    act(async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  const quickPanel = () => container.querySelector<HTMLElement>(".quick-options-panel")!;
  const quickButton = (name: string) =>
    [...quickPanel().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === name,
    )!;
  const copiesDialog = () =>
    document.querySelector<HTMLDialogElement>("dialog.collection-copies-dialog") ??
    document.querySelector<HTMLElement>(".collection-copies-dialog");
  const transferDialog = () => document.querySelector<HTMLDialogElement>("dialog.collection-retirement-dialog");

  beforeEach(() => {
    reads = [];
    localStorage.clear();
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      if (url.pathname === `/api/collection/named/collections/${ALPHA}`) reads.push(url);
      return defaultRead(path);
    });
    api.writeApiJson.mockImplementation(async (path: string, options?: { body?: unknown }) =>
      transferResult(path, options),
    );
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

  it("defaults to Every printing and sends group=card when One per card is chosen", async () => {
    await act(async () => root.render(screen()));
    await flush();
    expect(reads.at(-1)?.searchParams.get("group")).toBeNull();
    expect(container.querySelector(".collection-quantity")?.textContent).toBe("×1");

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Search options"]')!.click());
    expect(quickButton("Every printing").getAttribute("aria-pressed")).toBe("true");
    expect(quickButton("One per card").getAttribute("aria-pressed")).toBe("false");
    await act(async () => quickButton("One per card").click());
    await flush();

    expect(reads.at(-1)?.searchParams.get("group")).toBe("card");
    expect(container.querySelector(".collection-quantity")?.textContent).toBe("×3");
    expect(loadBinderGroupPrintings(ALPHA, localStorage)).toBe(true);
  });

  it("stops paging at matchingCards instead of matchingLots", async () => {
    localStorage.setItem(
      COLLECTION_DISPLAY_PREFERENCES_KEY,
      JSON.stringify({
        version: 1,
        binderSorts: { [ALPHA]: { sort: "price", direction: "desc", groupPrintings: true } },
      }),
    );
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      if (url.pathname === `/api/collection/named/collections/${ALPHA}`) {
        reads.push(url);
        return detailPage({ items: [groupedItem], matchingLots: 5, matchingCards: 1 });
      }
      return defaultRead(path);
    });
    await act(async () => root.render(screen()));
    await flush();

    expect(reads).toHaveLength(1);
    expect(reads[0]?.searchParams.get("group")).toBe("card");
    expect(container.querySelector(".auto-load-sentinel")).toBeNull();
    expect(container.querySelector(".show-more")).toBeNull();
  });

  it("ignores a late answer from the other printings mode", async () => {
    const pending: Array<{ url: URL; resolve: (value: unknown) => void }> = [];
    let detailCalls = 0;
    api.readApiJson.mockImplementation((path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      if (url.pathname !== `/api/collection/named/collections/${ALPHA}`) return Promise.resolve(defaultRead(path));
      detailCalls += 1;
      if (detailCalls === 1) return Promise.resolve(detailPage({ items: [copy(LOT_A, 1)], matchingLots: 1 }));
      return new Promise((resolve) => pending.push({ url, resolve }));
    });
    await act(async () => root.render(screen()));
    await flush();

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Search options"]')!.click());
    await act(async () => quickButton("One per card").click());
    await flush();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.url.searchParams.get("group")).toBe("card");

    await act(async () => quickButton("Every printing").click());
    await flush();
    expect(pending).toHaveLength(2);
    expect(pending[1]?.url.searchParams.get("group")).toBeNull();

    await act(async () => {
      pending[1]!.resolve(detailPage({ items: [copy(LOT_A, 1, { cardName: "Latest ungrouped" })], matchingLots: 1 }));
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).toContain("Latest ungrouped");

    await act(async () => {
      pending[0]!.resolve(
        detailPage({
          items: [{ ...groupedItem, cardName: "Late grouped" }],
          matchingLots: 1,
          matchingCards: 1,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).toContain("Latest ungrouped");
    expect(container.textContent).not.toContain("Late grouped");
  });

  it("asks which copy before a grouped move and sends only the chosen lot", async () => {
    localStorage.setItem(
      COLLECTION_DISPLAY_PREFERENCES_KEY,
      JSON.stringify({
        version: 1,
        binderSorts: { [ALPHA]: { sort: "price", direction: "desc", groupPrintings: true } },
      }),
    );
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    api.writeApiJson.mockImplementation(async (path: string, options?: { body?: unknown }) => {
      writes.push({ path, body: (options?.body ?? {}) as Record<string, unknown> });
      return transferResult(path, options);
    });
    await act(async () => root.render(screen()));
    await flush();

    const search = container.querySelector<HTMLInputElement>(`#collection-named-${ALPHA}-collection-search`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Fixture");
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flush();

    const tile = container.querySelector<HTMLElement>(".collection-card")!;
    await act(async () =>
      tile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 9, clientY: 9 })),
    );
    await flush();
    const move = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (button) => button.textContent === "Move to binder…",
    )!;
    await act(async () => move.click());
    await flush();

    expect(copiesDialog()?.querySelector("h2")?.textContent).toBe("Which copy do you want to move?");
    const copiesRead = reads.filter((url) => url.searchParams.get("card") === ORACLE).at(-1);
    expect(copiesRead?.searchParams.get("q")).toBe("Fixture");
    expect(copiesRead?.searchParams.get("group")).toBeNull();
    expect(writes).toHaveLength(0);

    const rows = [...copiesDialog()!.querySelectorAll<HTMLElement>(".collection-card")];
    expect(rows).toHaveLength(2);
    await act(async () => rows[0]!.querySelector<HTMLButtonElement>(".browse-tile-image")!.click());
    await flush();

    expect(copiesDialog()).not.toBeNull();
    expect(transferDialog()?.querySelector("h2")?.textContent).toBe("Move Fixture Dawn to binder");
    expect(writes).toHaveLength(0);
    expect(api.writeApiJson).not.toHaveBeenCalled();
    const binder = transferDialog()!.querySelector<HTMLElement>('input[type="radio"], [role="radio"]')!;
    await act(async () => binder.click());
    await flush();
    await act(async () =>
      [...transferDialog()!.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent?.trim() === "Move")!
        .click(),
    );
    await flush();

    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toContain(`/lots/${LOT_A}/transfer`);
    expect(writes[0]?.body).toMatchObject({ action: "move", quantity: 1 });
    expect(writes.some((write) => write.path.includes(LOT_B))).toBe(false);
  });

  it("appends the next collection set batch and skips duplicate set codes", async () => {
    const setReads: URL[] = [];
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      if (url.pathname.endsWith("/sets")) {
        setReads.push(url);
        const offset = Number(url.searchParams.get("offset"));
        return offset === 0
          ? {
              offset,
              limit: 60,
              totalSets: 120,
              sets: [setProgress("s1", "First set"), setProgress("s2", "Second set")],
            }
          : {
              offset,
              limit: 60,
              totalSets: 120,
              sets: [setProgress("s2", "Duplicate set"), setProgress("s3", "Third set")],
            };
      }
      return defaultRead(path);
    });
    await act(async () => root.render(screen()));
    await flush();
    const setButton = [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
      (button) => button.textContent?.trim() === "Set",
    )!;
    await act(async () => setButton.click());
    await flush();
    expect(container.querySelectorAll(".collection-set-option")).toHaveLength(2);
    expect(container.querySelector(".collection-result-count")?.textContent).toContain("2 of 120 sets shown");
    await act(async () => container.querySelector<HTMLButtonElement>(".show-more")!.click());
    await flush();
    expect(setReads).toHaveLength(2);
    expect(setReads.at(-1)?.searchParams.get("offset")).toBe("2");
    expect(container.querySelectorAll(".collection-set-option")).toHaveLength(3);
    expect(container.textContent).not.toContain("Duplicate set");
    expect(container.querySelector(".collection-result-count")?.textContent).toContain("3 of 120 sets shown");
  });

  it("keeps loaded collection sets after a failed next batch and loads again from Try again", async () => {
    let failedOnce = false;
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      if (url.pathname.endsWith("/sets")) {
        const offset = Number(url.searchParams.get("offset"));
        if (offset === 0) {
          return { offset, limit: 60, totalSets: 120, sets: [setProgress("s1", "First set")] };
        }
        if (!failedOnce) {
          failedOnce = true;
          throw new Error("Set page broke");
        }
        return { offset, limit: 60, totalSets: 120, sets: [setProgress("s2", "Second set")] };
      }
      return defaultRead(path);
    });
    await act(async () => root.render(screen()));
    await flush();
    const setButton = [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
      (button) => button.textContent?.trim() === "Set",
    )!;
    await act(async () => setButton.click());
    await flush();
    await act(async () => container.querySelector<HTMLButtonElement>(".show-more")!.click());
    await flush();
    expect(container.querySelectorAll(".collection-set-option")).toHaveLength(1);
    expect(container.textContent).toContain("First set");
    expect(container.querySelector(".collection-set-directory")).not.toBeNull();
    expect(container.querySelector(".collection-result-count")?.textContent).toContain("1 of 120 sets shown");
    const failedButton = container.querySelector<HTMLButtonElement>(".show-more")!;
    expect(failedButton.textContent?.trim().startsWith("Try again")).toBe(true);
    await act(async () => failedButton.click());
    await flush();
    expect(container.querySelectorAll(".collection-set-option")).toHaveLength(2);
    expect(container.textContent).toContain("Second set");
    expect(container.querySelector(".collection-result-count")?.textContent).toContain("2 of 120 sets shown");
    const retriedButton = container.querySelector<HTMLButtonElement>(".show-more")!;
    expect(retriedButton.textContent?.trim().startsWith("Load more results")).toBe(true);
  });

  it("loads every copy page in the copies box and retries a failed read", async () => {
    let attempts = 0;
    const copyReads: URL[] = [];
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      copyReads.push(url);
      attempts += 1;
      if (attempts === 1) throw new Error("Copies failed");
      const offset = Number(url.searchParams.get("offset"));
      return detailPage({ items: [offset === 0 ? copy(LOT_A, 1) : copy(LOT_B, 2)], matchingLots: 2 });
    });
    await act(async () =>
      root.render(
        <CollectionCopiesDialog
          title="Fixture Dawn"
          subtitle="3 copies · $12.50"
          basePath={`/api/collection/named/collections/${ALPHA}`}
          named
          collectionId={ALPHA}
          query="mode=card&sort=price&direction=desc"
          oracleId={ORACLE}
          writeToken="token"
          onClose={() => {}}
          onChoose={() => {}}
        />,
      ),
    );
    await flush();

    const error = document.querySelector<HTMLElement>('[role="alert"]')!;
    expect(error.textContent).toContain("Copies failed");
    const retry = [...error.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Try again",
    )!;
    await act(async () => retry.click());
    await flush();

    expect(document.querySelectorAll(".collection-copies-list .collection-card")).toHaveLength(2);
    const copiesRequests = copyReads.filter((url) => url.searchParams.get("card") === ORACLE);
    expect(copiesRequests.map((url) => url.searchParams.get("offset"))).toEqual(["0", "0", "1"]);
  });
});
