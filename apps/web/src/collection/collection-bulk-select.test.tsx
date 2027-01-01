// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionLotBulkEditDialog } from "./collection-lot-bulk-dialogs.js";
import { CollectionScreen } from "./CollectionScreen.js";
import type { CollectionItem } from "../shared/types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const ALPHA = "11111111-1111-4111-8111-111111111111";
const TRADES = "22222222-2222-4222-8222-222222222222";
const NEW_BINDER = "77777777-7777-4777-8777-777777777771";
const PRINTING = "44444444-4444-4444-8444-444444444444";
const HEAD = "55555555-5555-4555-8555-555555555551";
const TRADES_HEAD = "55555555-5555-4555-8555-555555555552";
const AFTER_SOURCE = "66666666-6666-4666-8666-666666666661";
const AFTER_TARGET = "66666666-6666-4666-8666-666666666662";
const MIXED = "__mixed__";

type SelectionLot = {
  lotId: string;
  oracleId?: string;
  quantity: number;
  finish?: "nonfoil" | "foil" | "etched";
  condition: string;
  language?: string;
  purchasePriceAmount?: string;
  purchasePriceCurrency?: string;
  proxy: boolean | null;
  signed: boolean | null;
  altered: boolean | null;
  misprint: boolean | null;
};

const lotIdFor = (index: number) => `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`;
const oracleIdFor = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

function makeLot(index: number, overrides: Partial<SelectionLot> = {}): SelectionLot {
  return {
    lotId: lotIdFor(index),
    oracleId: oracleIdFor(index),
    quantity: 1,
    finish: "foil",
    condition: "near_mint",
    language: "en",
    purchasePriceAmount: "1.00",
    purchasePriceCurrency: "USD",
    proxy: false,
    signed: false,
    altered: false,
    misprint: false,
    ...overrides,
  };
}

function itemFromLot(lot: SelectionLot, index: number): CollectionItem {
  return {
    lotId: lot.lotId,
    oracleId: lot.oracleId,
    cardName: `Fixture Card ${index + 1}`,
    setCode: "tst",
    setName: "Test Fixture Set",
    collectorNumber: String(index + 1),
    finish: lot.finish,
    condition: lot.condition,
    language: lot.language,
    quantity: lot.quantity,
    printingId: PRINTING,
    purchasePriceAmount: lot.purchasePriceAmount,
    purchasePriceCurrency: lot.purchasePriceCurrency,
    signed: lot.signed,
    proxy: lot.proxy,
    altered: lot.altered,
    misprint: lot.misprint,
    comparisonPrice: { state: "missing" },
  };
}

const overview = (collectionId: string, displayName: string) => ({
  collectionId,
  displayName,
  kind: "manual",
  accentColor: null,
  coverImage: null,
  activeSnapshotId: collectionId === ALPHA ? HEAD : TRADES_HEAD,
  totalLots: 1,
  totalQuantity: 1,
  currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
});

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

let container: HTMLDivElement;
let root: Root;
let lots: SelectionLot[];
let detailOverride: CollectionItem[] | null;
let lotsAnswer: ((url: URL) => Promise<Response> | Response) | null;
let bulkAnswer: ((body: Record<string, unknown>) => Promise<Response> | Response) | null;
let undoAnswer: ((body: Record<string, unknown>) => Promise<Response> | Response) | null;
let reads: URL[];
let bulkWrites: Array<Record<string, unknown>>;
let undos: Array<Record<string, unknown>>;

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 30)));
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
  await flush();
};
const buttonNamed = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
  );
const card = (lotId: string) => container.querySelector<HTMLElement>(`[data-lot-id="${lotId}"]`)!;
const barStatus = () => container.querySelector<HTMLElement>(".collection-select-bar [role='status']")?.textContent;
const dialog = () => document.querySelector<HTMLDialogElement>("dialog");
const dialogButton = (name: string) =>
  [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (item) => item.textContent?.trim() === name,
  );

async function renderScreen() {
  await act(async () => root.render(screen()));
  await flush();
}

async function enterSelect() {
  await click(buttonNamed("Select")!);
  await flush();
}

function defaultBulkResponse(body: Record<string, unknown>) {
  const action = body.action as string;
  const undo =
    action === "move"
      ? [
          { collectionId: ALPHA, expectedActiveSnapshotId: AFTER_SOURCE },
          { collectionId: TRADES, expectedActiveSnapshotId: AFTER_TARGET },
        ]
      : action === "copy"
        ? [{ collectionId: TRADES, expectedActiveSnapshotId: AFTER_TARGET }]
        : [{ collectionId: ALPHA, expectedActiveSnapshotId: AFTER_SOURCE }];
  if (action === "remove") {
    lots = [];
    detailOverride = null;
  }
  return Response.json({ undo });
}

beforeEach(async () => {
  lots = [makeLot(1), makeLot(2), makeLot(3), makeLot(4)];
  detailOverride = null;
  lotsAnswer = null;
  bulkAnswer = null;
  undoAnswer = null;
  reads = [];
  bulkWrites = [];
  undos = [];
  vi.stubGlobal("fetch", async (path: string, options?: RequestInit) => {
    const url = new URL(path, "http://127.0.0.1");
    const method = options?.method ?? "GET";
    if (method === "GET" && url.pathname === `/api/collection/named/collections/${ALPHA}/lots`) {
      reads.push(url);
      if (lotsAnswer) return await lotsAnswer(url);
      return Response.json({ collectionId: ALPHA, activeSnapshotId: HEAD, lots });
    }
    if (method === "GET" && url.pathname === `/api/collection/named/collections/${ALPHA}`) {
      reads.push(url);
      const items = detailOverride ?? lots.map((lot, index) => itemFromLot(lot, index));
      const total = items.reduce((sum, entry) => sum + entry.quantity, 0);
      return Response.json({
        ...overview(ALPHA, "Alpha"),
        activeSnapshotId: HEAD,
        previousSnapshotId: null,
        totalLots: items.length,
        totalQuantity: total,
        matchingLots: items.length,
        matchingQuantity: total,
        offset: 0,
        limit: 60,
        items,
      });
    }
    if (method === "GET" && url.pathname === "/api/collection/named/collections") {
      return Response.json({ state: "available", collections: [overview(ALPHA, "Alpha"), overview(TRADES, "Trades")] });
    }
    if (method === "GET" && url.pathname === "/api/decks") return Response.json({ decks: [] });
    if (method === "POST" && url.pathname === "/api/collection/named/collections") {
      const body = JSON.parse(String(options?.body)) as { displayName: string };
      return Response.json({
        collectionId: NEW_BINDER,
        displayName: body.displayName,
        accentColor: null,
        coverImage: null,
      });
    }
    if (method === "POST" && url.pathname === `/api/collection/named/collections/${ALPHA}/lots/bulk`) {
      const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
      bulkWrites.push(body);
      return bulkAnswer ? await bulkAnswer(body) : defaultBulkResponse(body);
    }
    if (method === "POST" && url.pathname.endsWith("/undo")) {
      const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
      undos.push(body);
      if (undoAnswer) return await undoAnswer(body);
      return Response.json({ collectionId: ALPHA, fromSnapshotId: AFTER_SOURCE, toSnapshotId: HEAD });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe("binder bulk selection", () => {
  it("selects a shift range in the shown order and toggles with Space", async () => {
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    expect(barStatus()).toBe("1 card selected");
    await act(async () =>
      card(lotIdFor(3)).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true })),
    );
    await flush();
    expect(barStatus()).toBe("3 cards selected");
    for (const index of [1, 2, 3])
      expect(
        container.querySelector<HTMLInputElement>(`input[aria-label="Select Fixture Card ${index}"]`)!.checked,
      ).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Select Fixture Card 4"]')!.checked).toBe(false);

    const tile = card(lotIdFor(4)).querySelector<HTMLElement>(".browse-tile-image")!;
    tile.focus();
    await act(async () =>
      tile.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })),
    );
    await flush();
    expect(barStatus()).toBe("4 cards selected");
  });

  it("keeps Escape in an input and returns focus to Select when leaving selection", async () => {
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    const search = container.querySelector<HTMLInputElement>('input[type="search"][id$="-collection-search"]')!;
    search.focus();
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(barStatus()).toBe("1 card selected");
    const select = buttonNamed("Select")!;
    select.focus();
    await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await flush();
    expect(container.querySelector(".collection-select-bar")).toBeNull();
    expect(select.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(select);
  });

  it("selects every lot behind a grouped tile", async () => {
    const oracle = oracleIdFor(9);
    lots = [
      makeLot(1, { oracleId: oracle, quantity: 2, finish: "foil" }),
      makeLot(2, { oracleId: oracle, quantity: 3, finish: "nonfoil" }),
      makeLot(3),
    ];
    detailOverride = [
      {
        ...itemFromLot(lots[0]!, 0),
        cardName: "Grouped Card",
        group: { lots: 2, versions: 2, quantity: 5, pricedQuantity: 0, value: null },
      },
      itemFromLot(lots[2]!, 2),
    ];
    await renderScreen();
    await enterSelect();
    await click(card(lots[0]!.lotId));
    expect(barStatus()).toBe("5 cards selected");
    expect(card(lots[0]!.lotId).className).toContain("collection-card--selected");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Select Grouped Card"]')!.checked).toBe(true);
  });

  it("Select all includes lots that are not loaded on the screen", async () => {
    lots = [
      makeLot(1, { quantity: 1 }),
      makeLot(2, { quantity: 1 }),
      makeLot(3, { quantity: 2 }),
      makeLot(4, { quantity: 2 }),
    ];
    detailOverride = [itemFromLot(lots[0]!, 0), itemFromLot(lots[1]!, 1)];
    await renderScreen();
    await enterSelect();
    await click(buttonNamed("Select all")!);
    expect(barStatus()).toBe("6 cards selected");
    await click(buttonNamed("Remove…")!);
    await click(dialogButton("Remove")!);
    expect(bulkWrites[0]!.lots).toEqual([
      { lotId: lotIdFor(1), quantity: 1, expectedActiveSnapshotId: HEAD },
      { lotId: lotIdFor(2), quantity: 1, expectedActiveSnapshotId: HEAD },
      { lotId: lotIdFor(3), quantity: 2, expectedActiveSnapshotId: HEAD },
      { lotId: lotIdFor(4), quantity: 2, expectedActiveSnapshotId: HEAD },
    ]);
  });

  it("clears the selection and loads the lots again when a filter changes", async () => {
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    expect(barStatus()).toBe("1 card selected");
    await click(buttonNamed("Filters")!);
    const foil = [...container.querySelectorAll<HTMLButtonElement>(".filter-overlay-panel button")].find(
      (item) => item.textContent === "Foil",
    )!;
    await click(foil);
    await flush();
    expect(barStatus()).toBe("0 cards selected");
    expect(
      reads
        .filter((url) => url.pathname.endsWith("/lots"))
        .at(-1)
        ?.searchParams.get("filters"),
    ).toContain("foil");
  });

  it("keeps the binder usable when the lots request fails or never answers", async () => {
    lotsAnswer = () => Response.json({ error: "Unavailable" }, { status: 500 });
    await renderScreen();
    await enterSelect();
    expect(barStatus()).toBeUndefined();
    expect(container.querySelector(".collection-select-bar")?.textContent).toContain("The cards could not be read.");
    expect(container.querySelector(".collection-select-bar")?.textContent).toContain("Try again");
    expect(container.querySelectorAll(".collection-card")).toHaveLength(4);
    await click(
      [...container.querySelectorAll<HTMLButtonElement>(".view-switch button")].find((b) => b.textContent === "List")!,
    );
    expect(
      [...container.querySelectorAll<HTMLButtonElement>(".view-switch button")]
        .find((b) => b.textContent === "List")!
        .getAttribute("aria-pressed"),
    ).toBe("true");
    lotsAnswer = null;
    await click(
      [...container.querySelectorAll<HTMLButtonElement>(".collection-select-bar button")].find(
        (b) => b.textContent === "Try again",
      )!,
    );
    expect(barStatus()).toBe("0 cards selected");
  });

  it("does not block the binder while the lots request never answers", async () => {
    lotsAnswer = () => new Promise<Response>(() => {});
    await renderScreen();
    await enterSelect();
    expect(barStatus()).toBe("Loading cards…");
    expect(container.querySelectorAll(".collection-card")).toHaveLength(4);
    const search = container.querySelector<HTMLInputElement>('input[type="search"][id$="-collection-search"]')!;
    expect(search.disabled).toBe(false);
    await click(
      [...container.querySelectorAll<HTMLButtonElement>(".view-switch button")].find((b) => b.textContent === "Grid")!,
    );
    expect(container.querySelectorAll(".collection-card")).toHaveLength(4);
    await click(buttonNamed("Select")!);
    expect(buttonNamed("Select")!.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".collection-select-bar")).toBeNull();
  });

  it("Edit shows Mixed values and sends only the touched field", async () => {
    lots = [
      makeLot(1, {
        finish: "foil",
        condition: "near_mint",
        language: "en",
        purchasePriceAmount: "1.00",
        proxy: true,
        signed: false,
        misprint: false,
      }),
      makeLot(2, {
        finish: "nonfoil",
        condition: "good",
        language: "ja",
        purchasePriceAmount: "2.00",
        proxy: false,
        signed: true,
        misprint: null,
      }),
    ];
    await renderScreen();
    await enterSelect();
    await click(buttonNamed("Select all")!);
    await click(buttonNamed("Edit…")!);
    const form = dialog()!;
    expect(form.querySelector("h2")?.textContent).toBe("Edit 2 cards");
    const rows = [...form.querySelectorAll<HTMLElement>(".search-filter-row")];
    const rowFor = (label: string) =>
      rows.find((row) => row.querySelector(".search-filter-row__label")?.textContent?.startsWith(label))!;
    expect(rowFor("Finish").textContent).toContain("Mixed");
    const condition = rowFor("Condition").querySelector<HTMLSelectElement>("select")!;
    expect(condition.options[condition.selectedIndex]?.textContent).toBe("Mixed");
    const language = rowFor("Language").querySelector<HTMLSelectElement>("select")!;
    expect(language.options[language.selectedIndex]?.textContent).toBe("Mixed");
    const price = rowFor("Purchase price").querySelector<HTMLInputElement>("input")!;
    expect(price.value).toBe("");
    expect(price.placeholder).toBe("Mixed");
    const mark = (label: string) =>
      [...rowFor("Marks").querySelectorAll("label")]
        .find((item) => item.textContent?.trim() === label)!
        .querySelector("input")!;
    expect(mark("Proxy").indeterminate).toBe(true);
    expect(mark("Signed").indeterminate).toBe(true);
    expect(mark("Altered").indeterminate).toBe(false);
    expect(mark("Altered").checked).toBe(false);
    expect(mark("Misprint").indeterminate).toBe(true);
    expect(dialogButton("Save")!.disabled).toBe(true);

    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(condition, "near_mint");
    await act(async () => condition.dispatchEvent(new Event("change", { bubbles: true })));
    expect(dialogButton("Save")!.disabled).toBe(false);
    await click(dialogButton("Save")!);
    expect(bulkWrites).toHaveLength(1);
    expect(bulkWrites[0]!.action).toBe("edit");
    expect(bulkWrites[0]!.changes).toEqual({ condition: "near_mint" });
    expect(bulkWrites[0]!.lots).toEqual([
      { lotId: lotIdFor(1), quantity: 1, expectedActiveSnapshotId: HEAD },
      { lotId: lotIdFor(2), quantity: 1, expectedActiveSnapshotId: HEAD },
    ]);
  });

  it("clears a shared price and uses the shared currency", async () => {
    lots = [
      makeLot(1, { purchasePriceAmount: "4.50", purchasePriceCurrency: "EUR" }),
      makeLot(2, { purchasePriceAmount: "4.50", purchasePriceCurrency: "EUR" }),
    ];
    await act(async () =>
      root.render(
        <CollectionLotBulkEditDialog
          count={2}
          lots={lots}
          collectionId={ALPHA}
          expectedActiveSnapshotId={HEAD}
          writeToken="token"
          trigger={null}
          onClose={() => {}}
          onReload={() => {}}
          onDone={() => {}}
        />,
      ),
    );
    const priceRow = [...dialog()!.querySelectorAll<HTMLElement>(".search-filter-row")].find((row) =>
      row.querySelector(".search-filter-row__label")?.textContent?.startsWith("Purchase price"),
    )!;
    expect(priceRow.querySelector(".search-filter-row__label")?.textContent).toBe("Purchase price (EUR)");
    const price = priceRow.querySelector<HTMLInputElement>("input")!;
    expect(price.value).toBe("4.50");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(price, "");
    await act(async () => price.dispatchEvent(new Event("input", { bubbles: true })));
    await click(dialogButton("Save")!);
    expect(bulkWrites[0]!.changes).toEqual({ purchasePrice: null });
  });

  it("shows the finish refusal sentence when the server refuses a finish", async () => {
    lots = [makeLot(1)];
    bulkAnswer = () =>
      Response.json(
        { error: "Selected printing and finish do not resolve together.", code: "invalid-manual-holding" },
        { status: 400 },
      );
    await act(async () =>
      root.render(
        <CollectionLotBulkEditDialog
          count={1}
          lots={lots}
          collectionId={ALPHA}
          expectedActiveSnapshotId={HEAD}
          writeToken="token"
          trigger={null}
          onClose={() => {}}
          onReload={() => {}}
          onDone={() => {}}
        />,
      ),
    );
    await click(
      [...dialog()!.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
        (b) => b.textContent === "Etched",
      )!,
    );
    await click(dialogButton("Save")!);
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(
      "One of these cards does not come in that finish. Nothing was changed.",
    );
    expect(bulkWrites).toHaveLength(1);
  });

  it("shows the server sentence and Reload on 409 without writing anything", async () => {
    bulkAnswer = () =>
      Response.json(
        { error: "A binder changed in another window. Reload it and try again.", code: "stale-source-head" },
        { status: 409 },
      );
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    await click(buttonNamed("Move to…")!);
    const transfer = dialog()!;
    await flush();
    await click(transfer.querySelector<HTMLButtonElement>(`[role="radio"][data-collection-id="${TRADES}"]`)!);
    await click(dialogButton("Move")!);
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(
      "A binder changed in another window. Reload it and try again.",
    );
    expect(dialogButton("Move")).toBeUndefined();
    expect(dialogButton("Reload")).toBeDefined();
    expect(bulkWrites).toHaveLength(1);
    expect(container.querySelector(".collection-undo-toast")).toBeNull();
    expect(container.querySelectorAll(".collection-card")).toHaveLength(4);
    const readsBefore = reads.length;
    await click(dialogButton("Reload")!);
    expect(dialog()).toBeNull();
    expect(reads.length).toBeGreaterThan(readsBefore);
    expect(barStatus()).toBe("0 cards selected");
  });

  it("shows the unconfirmed sentence and Reload when the bulk request has no status", async () => {
    bulkAnswer = () => Promise.reject(new TypeError("Failed to fetch"));
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    await click(buttonNamed("Move to…")!);
    await flush();
    await click(dialog()!.querySelector<HTMLButtonElement>(`[role="radio"][data-collection-id="${TRADES}"]`)!);
    await click(dialogButton("Move")!);
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(
      "The change could not be confirmed. Reload the binder to check its result.",
    );
    expect(dialogButton("Reload")).toBeDefined();
    expect(bulkWrites).toHaveLength(1);
  });

  it("keeps the new binder name outside the bulk form so Enter cannot move the cards", async () => {
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    await click(buttonNamed("Move to…")!);
    await flush();
    await click(dialog()!.querySelector<HTMLButtonElement>(`[role="radio"][data-collection-id="${TRADES}"]`)!);
    await click(dialog()!.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!);
    const nameInput = document.querySelector<HTMLInputElement>("dialog.binder-dialog .binder-dialog-name input")!;
    expect(nameInput.form).toBeNull();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Enter binder");
    await act(async () => nameInput.dispatchEvent(new Event("input", { bubbles: true })));
    await act(async () =>
      nameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })),
    );
    await flush();
    expect(bulkWrites).toEqual([]);
  });

  it("sends both binders from a move and leaves also out of a single undo", async () => {
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    await click(buttonNamed("Move to…")!);
    await flush();
    await click(dialog()!.querySelector<HTMLButtonElement>(`[role="radio"][data-collection-id="${TRADES}"]`)!);
    await click(dialogButton("Move")!);
    expect(container.querySelector(".collection-undo-toast")?.textContent).toContain("Moved 1 card to Trades");
    expect(barStatus()).toBe("0 cards selected");
    expect(buttonNamed("Select")!.getAttribute("aria-pressed")).toBe("true");
    await click(
      [...container.querySelectorAll<HTMLButtonElement>(".collection-undo-toast button")].find(
        (b) => b.textContent?.trim() === "Undo",
      )!,
    );
    expect(undos.at(-1)).toEqual({
      expectedActiveSnapshotId: AFTER_SOURCE,
      also: { collectionId: TRADES, expectedActiveSnapshotId: AFTER_TARGET },
    });
    expect(container.querySelector(".collection-undo-toast")?.textContent).toContain("Undone.");

    // A single-entry undo (remove) must omit also entirely.
    lots = [makeLot(1)];
    await click(card(lotIdFor(1)));
    await click(buttonNamed("Remove…")!);
    expect(dialog()!.querySelector("h2")?.textContent).toBe("Remove 1 card?");
    expect(dialog()!.textContent).toContain("They leave this binder. You can undo this right after.");
    await click(dialogButton("Remove")!);
    expect(container.querySelector(".collection-undo-toast")?.textContent).toContain("Removed 1 card");
    await click(
      [...container.querySelectorAll<HTMLButtonElement>(".collection-undo-toast button")].find(
        (b) => b.textContent?.trim() === "Undo",
      )!,
    );
    const single = undos.at(-1)!;
    expect(Object.keys(single).sort()).toEqual(["expectedActiveSnapshotId"]);
    expect(single).toEqual({ expectedActiveSnapshotId: AFTER_SOURCE });
  });

  it("shows the 409 sentence when Undo is stale", async () => {
    await renderScreen();
    await enterSelect();
    await click(card(lotIdFor(1)));
    await click(buttonNamed("Remove…")!);
    await click(dialogButton("Remove")!);
    undoAnswer = () => Response.json({ error: "stale", code: "stale-source-head" }, { status: 409 });
    await click(
      [...container.querySelectorAll<HTMLButtonElement>(".collection-undo-toast button")].find(
        (b) => b.textContent?.trim() === "Undo",
      )!,
    );
    expect(container.querySelector(".collection-undo-toast")?.textContent).toContain(
      "The binder changed since then, so this can't be undone.",
    );
  });
});
