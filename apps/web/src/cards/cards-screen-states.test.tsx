// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppRoute } from "../navigation.js";
import { CardsScreen } from "./CardsScreen.js";
import { openCardsSet } from "./cards-search-state.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};

const oracleId = "10000000-0000-4000-8000-000000000001";
const printingId = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const source = { state: "known", value: "90000000-0000-4000-8000-000000000001" };
const missing = { state: "unknown", reason: "unresolved" };
const variant = (number: number, language = "en") => ({
  printingId: printingId(number),
  canonicalName: "Fixture",
  printedName: "Fixture",
  setCode: "tst",
  setName: "Test set",
  collectorNumber: String(number),
  language,
  releasedAt: missing,
  rarity: missing,
  games: ["paper"],
  finish: "nonfoil",
  eligible: true,
  exclusionReasons: [],
  observations: [],
  comparisonPrice: missing,
  images: [],
  isResolvedPrinting: false,
  textFaces: [
    {
      faceIndex: 0,
      oracleText: missing,
      printedText: missing,
      flavorText: missing,
      oracleSource: source,
      printingSource: source,
    },
  ],
});
const browserResult = {
  state: "resolved",
  card: { oracleId, canonicalName: "Fixture" },
  filters: {
    comparison: { currency: "USD", provider: "fixture", basis: "retail", condition: null },
    asOf: "2026-12-23T00:00:00-05:00",
  },
  // Number 3 exists only in Italian, so the list leaves it out (D036).
  variants: [variant(1), variant(2), variant(3, "it")],
  coverage: {
    totalPrintings: 3,
    totalVariants: 3,
    eligibleVariants: 3,
    knownComparisonPrices: 0,
    unknownComparisonPrices: 0,
    missingComparisonPrices: 3,
    conflictingObservations: 0,
    providers: [],
  },
};
const cardsPage = (names: string[], totalCards = names.length) => ({
  offset: 0,
  limit: 60,
  totalCards,
  cards: names.map((name, index) => ({
    oracleId: `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    canonicalName: name,
    matchedName: name,
    matchKind: "primary",
    printingId: printingId(100 + index),
  })),
});
const setsPage = (names: string[], totalSets = names.length, offset = 0) => ({
  offset,
  limit: 60,
  totalSets,
  sets: names.map((setName, index) => ({
    setCode: `s${offset + index}`,
    setName,
    printingCount: 1,
    releasedAt: missing,
    rarity: missing,
  })),
});

type Request = {
  path: string;
  options?: RequestInit;
  reply: (body: unknown, status?: number) => Promise<void>;
};
let requests: Request[];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Every reply is sent by the test, even to an aborted request: a late old reply is one of the cases.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (path: string, options?: RequestInit) =>
        new Promise<Response>((resolve) => {
          requests.push({
            path,
            options,
            reply: async (body, status = 200) => {
              resolve(Response.json(body, { status }));
              await flush();
            },
          });
        }),
    ),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  window.history.replaceState(null, "");
  vi.unstubAllGlobals();
});

const flush = (ms = 10) => act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const sent = (part: string) => requests.filter((request) => request.path.includes(part));
const last = (part: string) => {
  const request = sent(part).at(-1);
  if (!request) throw new Error(`no request for ${part}`);
  return request;
};
const text = () => container.textContent ?? "";
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((item) =>
    (item.getAttribute("aria-label") ?? item.textContent ?? "").trim().startsWith(name),
  );
const click = async (name: string) => {
  const target = button(name);
  if (!target) throw new Error(`no button ${name}`);
  await act(async () => target.click());
};
const input = () => container.querySelector<HTMLInputElement>("#catalog-search")!;
const change = (target: HTMLInputElement | HTMLSelectElement, value: string) =>
  act(async () => {
    const proto = target instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, value);
    target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
const enter = () =>
  act(async () => void input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
const field = (label: string) =>
  [...container.querySelectorAll("label")]
    .find((item) => item.textContent?.trim().startsWith(label))!
    .querySelector<HTMLInputElement>("input, select")!;
const headings = () => [...container.querySelectorAll("h1")].map((item) => item.textContent);

const calls = { push: vi.fn(), replace: vi.fn(), close: vi.fn() };
async function render(route: AppRoute = { view: "cards" }) {
  await act(async () =>
    root.render(
      <CardsScreen
        writeToken="token"
        route={route}
        active
        cardNameCount={null}
        onPushCardsRoute={calls.push}
        onReplaceCard={calls.replace}
        onCloseCard={calls.close}
      />,
    ),
  );
  return calls;
}
const enterOn = (target: HTMLElement) =>
  act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
const addSetFilter = async (code: string) => {
  await click("Filters");
  const setInput = container.querySelector<HTMLInputElement>("#catalog-set")!;
  await change(setInput, code);
  await enterOn(setInput);
};

it("finds the same search again after a reload on an open card", async () => {
  await render();
  await addSetFilter("tst");
  await change(container.querySelector<HTMLSelectElement>(".card-directory-toolbar select")!, "price");
  await change(input(), "Fixture");
  await enter();
  await last("q=Fixture").reply(cardsPage(["Fixture A"]));
  const search = last("q=Fixture").path;
  // A reload keeps the history entry's state and nothing else.
  await act(async () => root.unmount());
  requests = [];
  root = createRoot(container);
  await render({ view: "cards", oracleId });
  expect(last("/directory").path).toBe(search);
  await last("/directory").reply(cardsPage(["Fixture A"]));
  await render();
  expect(input().value).toBe("Fixture");
  expect(text()).toContain("Fixture A");
  expect(sent("/directory")).toHaveLength(1);
});

describe("Load more while a first page is pending", () => {
  it("cannot replace the pending first page of a new sort, and works again once it arrives", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Old"], 90));
    await change(container.querySelector<HTMLSelectElement>(".card-directory-toolbar select")!, "price");
    const pending = last("/directory");
    const before = requests.length;
    const loadMore = button("Load more results");
    if (loadMore) await act(async () => loadMore.click());
    expect(requests).toHaveLength(before);

    await pending.reply(cardsPage(["New"], 90));
    expect(text()).toContain("New");
    expect(text()).not.toContain("Loading cards");
    await click("Load more results");
    expect(last("/directory").path).toContain("offset=1");
  });

  it("does not append an old batch when a new sort starts while it is loading", async () => {
    const namedPage = (name: string, id: number, totalCards: number) => {
      const page = cardsPage([name], totalCards);
      page.cards[0] = {
        ...page.cards[0]!,
        oracleId: `30000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
        printingId: printingId(300 + id),
      };
      return page;
    };
    await render();
    await last("/directory").reply(namedPage("First batch", 0, 120));
    await click("Load more results");
    const oldBatch = last("/directory");
    expect(oldBatch.path).toContain("offset=1");
    await change(container.querySelector<HTMLSelectElement>(".card-directory-toolbar select")!, "price");
    const fresh = last("/directory");
    expect(fresh).not.toBe(oldBatch);
    expect(fresh.path).toContain("offset=0");
    await fresh.reply(namedPage("Fresh sort", 1, 120));
    await oldBatch.reply(namedPage("Old batch", 2, 120));
    expect(text()).toContain("Fresh sort");
    expect(text()).not.toContain("Old batch");
  });

  it("does the same in Sets", async () => {
    await render();
    await click("Set");
    await last("/api/sets?").reply(setsPage(["Old set"], 90));
    await click("Load more results");
    const oldBatch = last("/api/sets?");
    expect(oldBatch.path).toContain("offset=1");
    await change(input(), "new");
    await flush(250);
    const pending = last("/api/sets?");
    expect(pending).not.toBe(oldBatch);
    expect(button("Load more results")).toBeUndefined();
    const before = requests.length;
    const loadMore = button("Load more results");
    if (loadMore) await act(async () => loadMore.click());
    expect(requests).toHaveLength(before);
    await pending.reply(setsPage(["New set"], 90));
    expect(text()).toContain("New set");
    await oldBatch.reply(setsPage(["Old batch"], 90, 1));
    expect(text()).not.toContain("Old batch");
  });

  it("ignores a slow old reply that lands after the new one", async () => {
    await render();
    await click("Set");
    const old = last("/api/sets?");
    await change(input(), "new");
    await flush(250);
    await last("/api/sets?").reply(setsPage(["New set"]));
    await old.reply(setsPage(["Old set"]));
    expect(text()).toContain("New set");
    expect(text()).not.toContain("Old set");
  });
});

describe("set directory paging", () => {
  it("appends the next batch of sets", async () => {
    await render();
    await click("Set");
    await last("/api/sets?").reply(setsPage(["First set"], 120));
    expect(container.querySelectorAll(".set-option")).toHaveLength(1);
    await click("Load more results");
    const next = last("/api/sets?");
    expect(next.path).toContain("offset=1");
    await next.reply(setsPage(["Second set"], 120, 1));
    expect(container.querySelectorAll(".set-option")).toHaveLength(2);
    expect(text()).toContain("First set");
    expect(text()).toContain("Second set");
    expect(text()).toContain("2 of 120 shown");
  });

  it("keeps loaded sets after a failed next batch and loads again from Try again", async () => {
    await render();
    await click("Set");
    await last("/api/sets?").reply(setsPage(["First set"], 120));
    await click("Load more results");
    const failed = last("/api/sets?");
    await failed.reply({ error: "Set page broke" }, 500);
    expect(container.querySelectorAll(".set-option")).toHaveLength(1);
    expect(text()).toContain("First set");
    expect(text()).toContain("Try again");
    await click("Try again");
    const retried = last("/api/sets?");
    expect(retried).not.toBe(failed);
    expect(retried.path).toContain("offset=1");
    await retried.reply(setsPage(["Second set"], 120, 1));
    expect(container.querySelectorAll(".set-option")).toHaveLength(2);
    expect(text()).not.toContain("Try again");
  });
});

describe("a failed load can be retried", () => {
  it("retries a failed search from Enter on the same text and from Retry", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"]));
    await change(input(), "sol");
    await enter();
    await last("q=sol").reply({ error: "Search broke" }, 500);
    expect(text()).toContain("The card-name search is unavailable.");
    const failed = sent("/directory").length;

    await enter();
    expect(sent("/directory")).toHaveLength(failed + 1);
    await last("/directory").reply({ error: "Search broke" }, 500);

    await click("Retry");
    expect(document.activeElement).toBe(input());
    expect(sent("/directory")).toHaveLength(failed + 2);
    expect(text()).not.toContain("Search broke");
    await last("/directory").reply(cardsPage(["Sol Ring"]));
    expect(text()).toContain("Sol Ring");
    expect(button("Retry")).toBeUndefined();
  });

  it("does not send a finished search again on Enter", async () => {
    await render();
    await change(input(), "sol");
    await enter();
    await last("q=sol").reply(cardsPage(["Sol Ring"]));
    const before = requests.length;
    await enter();
    expect(requests).toHaveLength(before);
  });

  it("retries the card and set directories", async () => {
    await render();
    await last("/directory").reply({ error: "Cards broke" }, 500);
    await click("Retry");
    await last("/directory").reply(cardsPage(["Back again"]));
    expect(text()).toContain("Back again");

    await click("Set");
    await last("/api/sets?").reply({ error: "Sets broke" }, 500);
    expect(text()).toContain("The set directory is unavailable.");
    await click("Retry");
    await last("/api/sets?").reply(setsPage(["Set again"]));
    expect(text()).toContain("Set again");
    expect(text()).not.toContain("Sets broke");
  });
});

it("shows results for a search with spaces around it", async () => {
  await render();
  await change(input(), "  sol ");
  await enter();
  expect(last("/directory").path).toContain("q=sol&");
  await last("/directory").reply(cardsPage(["Sol Ring"]));
  expect(text()).toContain("Sol Ring");
});

describe("empty results", () => {
  it("names the filters when they match no card, and the catalog only when nothing is set", async () => {
    await render();
    await last("/directory").reply(cardsPage([]));
    expect(text()).toContain("No cards are available in the active catalog.");

    await addSetFilter("ZZZ");
    await last("/directory").reply(cardsPage([]));
    expect(text()).toContain("No cards match these filters.");
    expect(text()).not.toContain("No cards are available");
  });

  it("does the same in Sets", async () => {
    await render();
    await click("Set");
    await last("/api/sets?").reply(setsPage([]));
    expect(text()).toContain("No sets are available in the active catalog.");
    await change(field("Minimum printings"), "9999");
    await last("/api/sets?").reply(setsPage([]));
    expect(text()).toContain("No sets match these filters.");
  });

  it("refuses a set code the server would refuse, and still adds a real one", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"]));
    const before = requests.length;
    await addSetFilter("A-B");
    expect(text()).toContain("A set code has only letters and digits, 20 at most.");
    expect(requests).toHaveLength(before);
    const setInput = container.querySelector<HTMLInputElement>("#catalog-set")!;
    await change(setInput, "FDN");
    await enterOn(setInput);
    expect(decodeURIComponent(last("/directory").path)).toContain('"value":"FDN"');
  });
});

it("clears an old Sets error once the values are corrected", async () => {
  await render();
  await click("Set");
  await last("/api/sets?").reply(setsPage(["Any set"]));
  await change(field("Minimum printings"), "-1");
  await last("/api/sets?").reply({ error: "Counts must be non-negative integers." }, 400);
  expect(text()).toContain("non-negative integers");
  await change(field("Minimum printings"), "1");
  await last("/api/sets?").reply(setsPage(["Right set"]));
  expect(text()).toContain("Right set");
  expect(text()).not.toContain("non-negative integers");
});

describe("the card view over the list", () => {
  const picker = (name: string, number: number) => ({
    state: "resolved",
    faces: [],
    variants: [
      { printingId: printingId(number), canonicalName: name, setCode: "tst", collectorNumber: "1", language: "en" },
    ].map((option) => ({ ...option, finish: "nonfoil", eligible: true, comparisonPrice: missing })),
  });
  const dialog = () => container.querySelector("dialog");
  const route = (index: number): AppRoute => ({
    view: "cards",
    oracleId: `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    selectedPrintingId: printingId(100 + index),
  });
  const openHash = (index: number) => {
    const { oracleId: card, selectedPrintingId } = route(index) as { oracleId: string; selectedPrintingId: string };
    return `#cards/card/${card}?printing=${selectedPrintingId}`;
  };

  it("opens from a tile, keeps the list, steps, and gives the focus back on closing", async () => {
    const { push, replace, close } = await render();
    await last("/directory").reply(cardsPage(["One", "Two", "Three"]));
    button("Open Two")!.focus();
    await click("Open Two");
    expect(push).toHaveBeenCalledWith(openHash(1));
    const listReads = sent("/directory").length;
    await render(route(1));
    await last("printing-picker").reply(picker("Two", 101));
    expect(dialog()!.textContent).toContain("Two");
    expect(button("Open One")).toBeDefined();
    await click("Next card");
    expect(replace).toHaveBeenLastCalledWith(openHash(2));
    await render(route(2));
    expect(button("Next card")).toBeUndefined();
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    await click("Close card");
    expect(close).toHaveBeenCalled();
    await render({ view: "cards" });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(button("Open Three"));
    expect(sent("/directory")).toHaveLength(listReads);
  });

  it("loads more cards when the stepping comes near the end", async () => {
    await render();
    await last("/directory").reply(cardsPage(["One", "Two"], 90));
    const before = sent("/directory").length;
    await render(route(0));
    await flush();
    expect(sent("/directory").length).toBeGreaterThan(before);
    expect(last("/directory").path).toContain("offset=2");
  });

  it("opens a link over the list", async () => {
    await render({ view: "cards", oracleId });
    await last("/directory").reply(cardsPage(["Any"]));
    await last("printing-picker").reply({ state: "not-found" }, 404);
    expect(text()).toContain("Card not found");
    expect(headings()).toEqual(["Cards"]);
    expect(button("Open Any")).toBeDefined();
    expect(button("Next card")).toBeUndefined();
  });

  const binderId = "22222222-2222-4222-8222-222222222222";
  const snapshotId = "55555555-5555-4555-8555-555555555555";
  const nextSnapshotId = "55555555-5555-4555-8555-555555555556";
  const lotId = "33333333-3333-4333-8333-333333333331";
  const binderOverview = {
    state: "available",
    collections: [
      {
        collectionId: binderId,
        displayName: "Trade binder",
        kind: "manual",
        accentColor: null,
        coverImage: null,
        activeSnapshotId: snapshotId,
        totalLots: 0,
        totalQuantity: 0,
        currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
      },
    ],
  };
  const countsFor = (quantity: number) => ({
    counts: quantity
      ? [
          {
            printingId: printingId(100),
            finish: "nonfoil",
            quantity,
            holders: [{ kind: "binder", collectionId: binderId, displayName: "Trade binder", quantity }],
          },
        ]
      : [],
  });
  const binderDialog = () => container.querySelector<HTMLElement>(".add-to-binder-dialog")!;
  const inBinderDialog = (name: string) =>
    [...binderDialog().querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name,
    )!;
  const actionsButton = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(".card-view-actions button")].find(
      (item) => item.textContent?.trim() === name,
    )!;
  const openBinderDialog = async (finish = "nonfoil") => {
    if (finish !== "nonfoil") {
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>(".card-view-finishes button")]
          .find((item) => item.textContent === "Foil")!
          .click();
      });
    }
    actionsButton("Add to binder").focus();
    await click("Add to binder");
    await last("/api/collection/named/collections").reply(binderOverview);
    await act(async () => binderDialog().querySelector<HTMLButtonElement>('[role="radio"]')!.click());
  };
  const submitAdd = async (quantity: string, condition: string) => {
    await change(binderDialog().querySelector<HTMLInputElement>('input[type="number"]')!, quantity);
    await change(binderDialog().querySelector<HTMLSelectElement>("select")!, condition);
    await act(async () => inBinderDialog("Add to binder").click());
    return last("/cards");
  };

  it("adds from the shown printing and finish, refreshes the owned count, and undoes it", async () => {
    const { replace } = await render();
    await last("/directory").reply(cardsPage(["Fixture A", "Fixture B"]));
    await render(route(0));
    const pickerBody = picker("Fixture A", 100);
    pickerBody.variants.push({ ...pickerBody.variants[0]!, finish: "foil" });
    await last("printing-picker").reply(pickerBody);
    await last("printing-counts").reply(countsFor(0));
    const pickers = sent("printing-picker").length;
    await openBinderDialog("foil");
    const posted = await submitAdd("2", "good");
    expect(posted.options?.method).toBe("POST");
    expect(JSON.parse(String(posted.options?.body))).toEqual({
      expectedActiveSnapshotId: snapshotId,
      printingId: printingId(100),
      finish: "foil",
      quantity: 2,
      condition: "good",
      language: "en",
    });
    await posted.reply({ collectionId: binderId, snapshotId: nextSnapshotId, lotId });
    await flush();
    expect(text()).toContain("Added 2 copies to “Trade binder”.");
    expect(button("Undo")).toBeDefined();
    expect(document.activeElement).toBe(actionsButton("Add to binder"));
    expect(binderDialog()).toBeNull();

    await last("printing-counts").reply(countsFor(2));
    expect(text()).toContain("Owned 2");
    expect(sent("printing-picker")).toHaveLength(pickers);

    await act(async () => button("Undo")!.click());
    const undone = last("/undo");
    expect(JSON.parse(String(undone.options?.body))).toEqual({ expectedActiveSnapshotId: nextSnapshotId });
    await undone.reply({ collectionId: binderId, fromSnapshotId: nextSnapshotId, toSnapshotId: nextSnapshotId });
    await flush();
    expect(text()).toContain("Undone.");
    expect(button("Undo")).toBeUndefined();
    await last("printing-counts").reply(countsFor(0));
    expect(text()).not.toContain("Owned 2");
    expect(replace).not.toHaveBeenCalled();
  });

  it("ignores arrows inside the add dialog, says nothing was undone on a conflict, and clears the line on another card", async () => {
    const { replace } = await render();
    await last("/directory").reply(cardsPage(["Fixture A", "Fixture B"]));
    await render(route(0));
    await last("printing-picker").reply(picker("Fixture A", 100));
    await last("printing-counts").reply(countsFor(0));
    await openBinderDialog();
    await act(async () => {
      const field = binderDialog().querySelector<HTMLInputElement>('input[type="number"]')!;
      field.focus();
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(replace).not.toHaveBeenCalled();

    await act(async () => inBinderDialog("Add to binder").click());
    await last("/cards").reply({ collectionId: binderId, snapshotId: nextSnapshotId, lotId });
    await flush();
    await last("printing-counts").reply(countsFor(2));
    expect(text()).toContain("Added 1 copy to “Trade binder”.");

    await act(async () => button("Undo")!.click());
    await last("/undo").reply(
      { error: "This binder changed in another window. Reload it and try again.", code: "stale-source-head" },
      409,
    );
    await flush();
    expect(text()).toContain("This binder changed since, so nothing was undone.");
    expect(button("Undo")).toBeUndefined();

    await render(route(1));
    await last("printing-picker").reply(picker("Fixture B", 101));
    await last("printing-counts").reply(countsFor(0));
    expect(text()).not.toContain("nothing was undone");
    expect(text()).not.toContain("Added 1 copy");
  });

  const unknownText = { state: "unknown", reason: "unresolved" };
  const exactVariant = (number: number, finish: string | null) => ({
    printingId: printingId(number),
    canonicalName: "Fixture",
    printedName: "Fixture",
    setCode: "tst",
    setName: "Test set",
    collectorNumber: String(number),
    language: "en",
    finish,
    eligible: true,
    images: [],
    rarity: unknownText,
    releasedAt: unknownText,
    games: ["paper"],
    exclusionReasons: [],
    observations: [],
    textFaces: [
      {
        faceIndex: 0,
        oracleText: unknownText,
        printedText: unknownText,
        flavorText: unknownText,
        oracleSource: unknownText,
        printingSource: unknownText,
      },
    ],
    comparisonPrice: { state: "missing" },
    isResolvedPrinting: true,
  });
  const exactPrintingBody = (variants: unknown[]) => ({
    state: "resolved",
    card: { oracleId, canonicalName: "Fixture", platforms: ["paper"], versionKind: "paper" },
    filters: {
      comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
      asOf: "2026-01-01",
    },
    variants,
    coverage: {
      totalPrintings: 1,
      totalVariants: 1,
      eligibleVariants: 1,
      knownComparisonPrices: 0,
      unknownComparisonPrices: 0,
      missingComparisonPrices: 1,
      conflictingObservations: 0,
      providers: [],
    },
  });
  const menuItem = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === name)!;
  const clickMenuItem = async (name: string) => {
    await act(async () => menuItem(name).click());
    await flush();
  };
  const notice = () => container.querySelector<HTMLElement>(".deck-undo-toast.deck-action-notice");
  const noticeButton = (name: string) =>
    [...(notice()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name,
    )!;
  const tileSelect = (label: string) =>
    [...binderDialog().querySelectorAll("label")]
      .find((item) => item.textContent?.trim().startsWith(label))!
      .querySelector<HTMLSelectElement>("select")!;

  it("adds a tile's printing with the chosen finish and offers Undo on the list", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Fixture A", "Fixture B"]));
    await click("Add Fixture A");
    expect(menuItem("Add to binder…")).toBeDefined();
    await clickMenuItem("Add to binder…");
    const exact = last("/api/cards/printings");
    expect(exact.path).toContain(`printingId=${printingId(100)}`);
    expect(exact.path).toContain("scope=printing");
    await exact.reply(exactPrintingBody([exactVariant(100, "nonfoil"), exactVariant(100, "foil")]));
    expect(binderDialog()).not.toBeNull();
    expect(binderDialog().querySelector(".sheet-subtitle")?.textContent).toBe("TST #100 · Regular · English");
    expect([...tileSelect("Finish").options].map((option) => option.textContent)).toEqual(["Regular", "Foil"]);
    await change(tileSelect("Finish"), "foil");
    expect(binderDialog().querySelector(".sheet-subtitle")?.textContent).toBe("TST #100 · Foil · English");
    await last("/api/collection/named/collections").reply(binderOverview);
    await act(async () => binderDialog().querySelector<HTMLButtonElement>('[role="radio"]')!.click());
    await change(binderDialog().querySelector<HTMLInputElement>('input[type="number"]')!, "2");
    await change(tileSelect("Condition"), "good");
    await act(async () => inBinderDialog("Add to binder").click());
    const posted = last("/cards");
    expect(posted.options?.method).toBe("POST");
    expect(JSON.parse(String(posted.options?.body))).toEqual({
      expectedActiveSnapshotId: snapshotId,
      printingId: printingId(100),
      finish: "foil",
      quantity: 2,
      condition: "good",
      language: "en",
    });
    await posted.reply({ collectionId: binderId, snapshotId: nextSnapshotId, lotId });
    await flush();
    expect(binderDialog()).toBeNull();
    expect(notice()).not.toBeNull();
    expect(notice()!.textContent).toContain("Added 2 copies to “Trade binder”.");
    expect(noticeButton("Undo")).toBeDefined();
    expect(noticeButton("Dismiss")).toBeDefined();
    await act(async () => noticeButton("Undo").click());
    const undone = last("/undo");
    expect(JSON.parse(String(undone.options?.body))).toEqual({ expectedActiveSnapshotId: nextSnapshotId });
    await undone.reply({ collectionId: binderId, fromSnapshotId: nextSnapshotId, toSnapshotId: nextSnapshotId });
    await flush();
    expect(notice()!.textContent).toContain("Undone.");
    expect(noticeButton("Undo")).toBeUndefined();
    await act(async () => noticeButton("Dismiss").click());
    expect(notice()).toBeNull();
  });

  it("shows a notice for an unknown finish and sends nothing; a failed read says so", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Fixture A"]));
    await click("Add Fixture A");
    await clickMenuItem("Add to binder…");
    await last("/api/cards/printings").reply(exactPrintingBody([exactVariant(100, null)]));
    expect(binderDialog()).toBeNull();
    expect(notice()!.textContent).toContain("This printing's finish is not known, so it can't be added.");
    expect(requests.filter((request) => request.options?.method === "POST")).toEqual([]);

    await click("Add Fixture A");
    await clickMenuItem("Add to binder…");
    expect(notice()).toBeNull();
    await last("/api/cards/printings").reply({ error: "fixture read failure" }, 500);
    await flush();
    expect(binderDialog()).toBeNull();
    expect(notice()!.textContent).toContain("The printing could not be loaded. Try again.");
    await act(async () => noticeButton("Dismiss").click());
    expect(notice()).toBeNull();
  });

  it("ignores a late printing read after another card is opened", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Fixture A", "Fixture B"]));
    await click("Add Fixture A");
    await clickMenuItem("Add to binder…");
    const late = last("/api/cards/printings");
    await render(route(0));
    await last("printing-picker").reply(picker("Fixture A", 100));
    await last("printing-counts").reply(countsFor(0));
    await late.reply(exactPrintingBody([exactVariant(100, "nonfoil"), exactVariant(100, "foil")]));
    await flush();
    expect(container.querySelector(".add-to-binder-dialog")).toBeNull();
  });
});

it("offers List and one Grid, opens on Grid, and has the size slider only there", async () => {
  await render();
  await last("/directory").reply(cardsPage(["Any"]));
  const views = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Card directory view options"] button')];
  const slider = () => container.querySelector("input[type=range]");
  expect(views.map((view) => view.textContent)).toEqual(["List", "Grid"]);
  expect(views.map((view) => view.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  expect(slider()).not.toBeNull();
  await click("List");
  expect(slider()).toBeNull();
});

it("has exactly one h1 in every view", async () => {
  await render();
  expect(headings()).toEqual(["Cards"]);
  await last("/directory").reply(cardsPage(["Any"]));
  expect(headings()).toEqual(["Cards"]);
  await click("Set");
  await last("/api/sets?").reply(setsPage(["Any set"]));
  expect(headings()).toEqual(["Sets"]);
  await act(async () => container.querySelector<HTMLButtonElement>(".set-directory-grid button")!.click());
  await last("/api/sets/").reply({
    state: "resolved",
    set: { setCode: "s0", setName: "Any set" },
    scope: {},
    filters: browserResult.filters,
    variants: [variant(1)],
    coverage: browserResult.coverage,
    page: { offset: 0, limit: 60, returnedPrintings: 1, totalPrintings: 1, totalVariants: 1 },
  });
  expect(headings()).toEqual(["Any set (S0)"]);
});

describe("the Cards search bar and active filter chips", () => {
  it("shows filter chips under the bar and removes one", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"], 5));
    expect(text()).toContain("5 cards");
    await click("Filters");
    await click("Rare");
    expect(decodeURIComponent(last("/directory").path)).toContain('"value":"rare"');
    await last("/directory").reply(cardsPage(["Any"], 2));
    await click("Show 2 cards");
    expect(button("Remove Rare")).toBeDefined();
    expect(text()).toContain("2 cards");
    await click("Remove Rare");
    expect(decodeURIComponent(last("/directory").path)).not.toContain('"value":"rare"');
    await last("/directory").reply(cardsPage(["Any"], 5));
    expect(button("Remove Rare")).toBeUndefined();
    expect(text()).toContain("5 cards");
  });

  it("clears a submitted search with the back arrow but never clears filters", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"], 5));
    await click("Filters");
    await click("Rare");
    await last("/directory").reply(cardsPage(["Any"], 2));
    await click("Show 2 cards");
    await change(input(), "dragon");
    await enter();
    const search = last("q=dragon");
    expect(decodeURIComponent(search.path)).toContain('"value":"rare"');
    await search.reply(cardsPage(["Dragon"], 1));
    await click("Back to all cards");
    expect(input().value).toBe("");
    expect(button("Remove Rare")).toBeDefined();
    expect(text()).toContain("2 cards");
    expect(container.querySelector(".search-panel .back-to-directory")).toBeNull();
  });

  it("Clear all removes filters but keeps the search text and Printings", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"], 5));
    await change(input(), "dragon");
    await enter();
    await last("q=dragon").reply(cardsPage(["Dragon"], 1));
    await click("Filters");
    await click("Rare");
    await last("/directory").reply(cardsPage(["Dragon"], 1));
    await click("Every printing");
    await last("/directory").reply(cardsPage(["Dragon"], 1));
    await click("Clear all");
    const cleared = last("/directory");
    expect(cleared.path).not.toContain("filters=");
    expect(cleared.path).toContain("q=dragon");
    expect(cleared.path).toContain("groupPrintings=0");
    await cleared.reply(cardsPage(["Dragon"], 1));
    await click("Show 1 card");
    expect(input().value).toBe("dragon");
    expect(button("Remove Rare")).toBeUndefined();
  });

  it("keeps typed terms in the popover until searched, then moves them into the toolbar row", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"], 5));
    await change(input(), "t:elf");
    expect(container.querySelector(".search-panel-popover .search-chips")?.textContent).toContain("type contains elf");
    expect(container.querySelector(".card-directory-toolbar .search-chips")).toBeNull();
    await enter();
    await last("/directory").reply(cardsPage(["Elf"], 1));
    expect(container.querySelector(".search-panel-popover")).toBeNull();
    expect(container.querySelector(".card-directory-toolbar .search-chips")?.textContent).toContain(
      "type contains elf",
    );
    await click("Remove t:elf from the search");
    expect(input().value).toBe("");
    expect(container.querySelector(".card-directory-toolbar .search-chips")).toBeNull();
    await last("/directory").reply(cardsPage(["Any"], 5));
  });

  it("shows an unsupported-term warning below the toolbar row, outside the chip strip", async () => {
    await render();
    await last("/directory").reply(cardsPage(["Any"], 5));
    await change(input(), "t:elf usd>5");
    await enter();
    await last("/directory").reply(cardsPage(["Elf"], 1));
    const toolbar = container.querySelector<HTMLElement>(".card-directory-toolbar")!;
    const warning = toolbar.querySelector<HTMLElement>(".search-chip-warning")!;
    expect(warning).not.toBeNull();
    expect(warning.getAttribute("role")).toBe("status");
    expect(warning.textContent).toContain("broader than you asked for");
    expect(warning.closest(".directory-chip-scroll")).toBeNull();
    expect(toolbar.lastElementChild).toBe(warning);
    expect(toolbar.querySelector(".directory-chip-scroll .search-chip-warning")).toBeNull();
  });
});

describe("the set page sort, booster pills and ownership line", () => {
  const setResult = (
    overrides: {
      ownership?: { state: "known"; owned: number; total: number } | { state: "no-collection" };
      leftOut?: { total: number; unknown: number };
      variants?: ReturnType<typeof variant>[];
      totalPrintings?: number;
      set?: { setCode: string; setName: string };
    } = {},
  ) => {
    const variants = overrides.variants ?? [variant(1)];
    return {
      state: "resolved",
      set: overrides.set ?? { setCode: "s0", setName: "Any set" },
      scope: {},
      filters: browserResult.filters,
      page: {
        offset: 0,
        limit: 60,
        totalPrintings: overrides.totalPrintings ?? 1,
        totalVariants: variants.length,
        totalLanguages: 1,
      },
      ownership: overrides.ownership ?? { state: "known" as const, owned: 1, total: 1 },
      leftOut: overrides.leftOut ?? { total: 0, unknown: 0 },
      variants,
    };
  };
  const openSetPage = async (names = ["First", "Second"], index = 0) => {
    await render();
    await click("Set");
    await last("/api/sets?").reply(setsPage(names));
    await act(async () => container.querySelectorAll<HTMLButtonElement>(".set-option")[index]!.click());
    return last("/api/sets/printings");
  };
  const setSelect = () =>
    container.querySelector<HTMLSelectElement>('.set-printing-toolbar select[aria-label="Sort by"]')!;
  const pill = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(".set-booster-row button")].find(
      (item) => item.textContent === name,
    )!;

  it("remembers sort and direction for every set, resets pills on another set, and keeps focus on the control", async () => {
    const first = await openSetPage();
    expect(first.path).toContain("setCode=s0");
    expect(first.path).toContain("sort=number");
    expect(first.path).toContain("direction=asc");
    expect(first.path).not.toContain("booster=");
    await first.reply(setResult());
    const select = setSelect();
    expect(select.value).toBe("number");
    select.focus();
    await change(select, "price");
    const priced = last("/api/sets/printings");
    expect(priced.path).toContain("offset=0");
    expect(priced.path).toContain("sort=price");
    expect(priced.path).toContain("direction=desc");
    await priced.reply(setResult({ ownership: { state: "known", owned: 2, total: 2 } }));
    expect(document.activeElement).toBe(setSelect());
    expect(setSelect().value).toBe("price");
    expect(button("Sort descending")).toBeDefined();

    const regular = pill("Regular boosters");
    regular.focus();
    await act(async () => regular.click());
    const filtered = last("/api/sets/printings");
    expect(filtered.path).toContain("offset=0");
    expect(filtered.path).toContain("sort=price");
    expect(filtered.path).toContain("direction=desc");
    expect(filtered.path).toContain("booster=regular");
    await filtered.reply(
      setResult({ ownership: { state: "known", owned: 1, total: 1 }, leftOut: { total: 1, unknown: 0 } }),
    );
    expect(document.activeElement).toBe(regular);
    expect(pill("Regular boosters").getAttribute("aria-pressed")).toBe("true");

    await click("Back to sets");
    await act(async () => container.querySelectorAll<HTMLButtonElement>(".set-option")[1]!.click());
    const second = last("/api/sets/printings");
    expect(second.path).toContain("setCode=s1");
    expect(second.path).toContain("sort=price");
    expect(second.path).toContain("direction=desc");
    expect(second.path).not.toContain("booster=");
    await second.reply(setResult({ set: { setCode: "s1", setName: "Second" } }));
    expect(setSelect().value).toBe("price");
    expect(button("Sort descending")).toBeDefined();
    expect(
      [...container.querySelectorAll<HTMLButtonElement>(".set-booster-row button")].map((item) =>
        item.getAttribute("aria-pressed"),
      ),
    ).toEqual(["false", "false", "false", "false"]);
  });

  it("gives an opened set its own history step and closes it when that step is taken back", async () => {
    const push = vi.spyOn(window.history, "pushState");
    const first = await openSetPage();
    expect(push).toHaveBeenCalledTimes(1);
    push.mockRestore();
    await first.reply(setResult());
    const inSet = window.history.state;
    expect(inSet).toMatchObject({ setStep: true, setPlace: { owner: "cards", mode: "set", set: { setCode: "s0" } } });

    const pop = (state: unknown) =>
      act(async () => {
        window.history.replaceState(state, "");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    // Another screen's step leaves this one alone.
    await pop({ setPlace: { owner: "collection", mode: "set", set: null } });
    expect(container.querySelector(".set-option")).toBeNull();
    await pop({ setPlace: { owner: "cards", mode: "set", set: null } });
    expect(container.querySelectorAll(".set-option")).toHaveLength(2);
    const before = sent("/api/sets/printings").length;
    await pop(inSet);
    expect(sent("/api/sets/printings")).toHaveLength(before + 1);
    expect(last("/api/sets/printings").path).toContain("setCode=s0");
  });

  it("opens a set from Home in number order after another set was sorted by price", async () => {
    await (await openSetPage()).reply(setResult());
    await change(setSelect(), "price");
    await last("/api/sets/printings").reply(setResult());
    await render({ view: "home" });
    openCardsSet({
      setCode: "s9",
      setName: "From Home",
      printingCount: 20,
      releasedAt: { state: "unknown", reason: "unresolved" },
    });
    await render();
    const opened = last("/api/sets/printings");
    expect(opened.path).toContain("setCode=s9");
    expect(opened.path).toContain("sort=number");
    expect(opened.path).toContain("direction=asc");
    await opened.reply(setResult({ set: { setCode: "s9", setName: "From Home" } }));
    expect(setSelect().value).toBe("number");
  });

  it("shows the ownership sentences word for word, rounds down, and leaves out the percent at zero total", async () => {
    const first = await openSetPage();
    await first.reply(setResult({ ownership: { state: "known", owned: 212, total: 281 }, totalPrintings: 281 }));
    expect(text()).toContain("You own 212 of 281 cards (75%)");

    await act(async () => pill("Regular boosters").click());
    const filtered = last("/api/sets/printings");
    expect(filtered.path).toContain("booster=regular");
    await filtered.reply(
      setResult({
        ownership: { state: "known", owned: 181, total: 261 },
        leftOut: { total: 20, unknown: 12 },
        totalPrintings: 261,
      }),
    );
    expect(text()).toContain(
      "You own 181 of 261 cards from regular boosters (69%). 20 other printings are left out (12 with an unknown booster).",
    );

    await act(async () => pill("Collector boosters only").click());
    const pair = last("/api/sets/printings");
    expect(new URL(pair.path, "http://localhost").searchParams.get("booster")).toBe("regular,collector");
    await pair.reply(
      setResult({
        ownership: { state: "known", owned: 10, total: 20 },
        leftOut: { total: 5, unknown: 0 },
        totalPrintings: 20,
      }),
    );
    expect(text()).toContain("You own 10 of 20 cards from regular boosters and collector boosters only (50%)");
    expect(text()).not.toContain("unknown booster");

    await act(async () => pill("Regular boosters").click());
    const zero = last("/api/sets/printings");
    await zero.reply(
      setResult({
        ownership: { state: "known", owned: 0, total: 0 },
        leftOut: { total: 281, unknown: 0 },
        totalPrintings: 0,
      }),
    );
    expect(text()).toContain("You own 0 of 0 cards from collector boosters only");
    expect(text()).not.toContain("(0%)");
    expect(text()).not.toContain("%");
  });

  it("shows 99% for 99.6% owned, 100% only when all are owned, and the plain count with no collection", async () => {
    const first = await openSetPage();
    await first.reply(setResult({ ownership: { state: "known", owned: 249, total: 250 }, totalPrintings: 250 }));
    expect(text()).toContain("You own 249 of 250 cards (99%)");
    expect(text()).not.toContain("(100%)");

    await act(async () => pill("Regular boosters").click());
    const all = last("/api/sets/printings");
    await all.reply(
      setResult({
        ownership: { state: "known", owned: 7, total: 7 },
        leftOut: { total: 0, unknown: 0 },
        totalPrintings: 7,
      }),
    );
    expect(text()).toContain("You own 7 of 7 cards from regular boosters (100%)");

    await click("Back to sets");
    await act(async () => container.querySelectorAll<HTMLButtonElement>(".set-option")[1]!.click());
    const noCollection = last("/api/sets/printings");
    await noCollection.reply(
      setResult({
        set: { setCode: "s1", setName: "Second" },
        ownership: { state: "no-collection" },
        totalPrintings: 281,
      }),
    );
    expect(text()).toContain("281 cards");
    expect(text()).not.toContain("You own");
  });

  it("ignores a late answer from a sort that was replaced", async () => {
    const first = await openSetPage();
    await first.reply(setResult());
    await change(setSelect(), "price");
    const old = last("/api/sets/printings");
    await change(setSelect(), "name");
    const fresh = last("/api/sets/printings");
    expect(old.path).not.toBe(fresh.path);
    await fresh.reply(
      setResult({
        variants: [{ ...variant(1), canonicalName: "Fresh", printedName: "Fresh" }],
        ownership: { state: "known", owned: 1, total: 1 },
      }),
    );
    await old.reply(
      setResult({
        variants: [{ ...variant(2), canonicalName: "Old", printedName: "Old" }],
        ownership: { state: "known", owned: 1, total: 1 },
      }),
    );
    expect(text()).toContain("Fresh");
    expect(text()).not.toContain("Old");
  });
});

describe("the set search box", () => {
  const openSets = async () => {
    await render();
    await click("Set");
    await last("/api/sets?").reply(setsPage(["First", "Second"]));
  };
  const opened = () => sent("/api/sets/printings").map((request) => request.path);

  it("filters the grid with q after the typing pause, not before", async () => {
    await openSets();
    const before = requests.length;
    await change(input(), " s1 ");
    expect(requests).toHaveLength(before);
    // The old sets stay until the new ones arrive, marked as being searched.
    expect(text()).toContain("First");
    expect(text()).toContain("Searching…");
    expect(text()).not.toContain("shown");
    await flush(250);
    expect(last("/api/sets?").path).toContain("q=s1");
    await last("/api/sets?").reply(setsPage(["Second"]));
    expect(text()).toContain("Second");
    expect(text()).not.toContain("First");
    expect(text()).toContain("1 of 1 shown");
  });

  it("opens the set whose code equals the text ahead of the first tile, and keeps the text", async () => {
    await openSets();
    await change(input(), "S1");
    await enter();
    await flush(250);
    expect(opened()).toEqual([]);
    // Enter came before the answer; the set opens once it is there.
    await last("/api/sets?").reply(setsPage(["First", "Second"]));
    expect(opened()).toHaveLength(1);
    expect(opened()[0]).toContain("setCode=s1");
    expect(input().value).toBe("S1");
  });

  it("forgets an early Enter once the text changes", async () => {
    await openSets();
    await change(input(), "S1");
    await enter();
    await change(input(), "S");
    await flush(250);
    await last("/api/sets?").reply(setsPage(["First", "Second"]));
    expect(opened()).toEqual([]);
    await enter();
    expect(opened()).toHaveLength(1);
  });
});
