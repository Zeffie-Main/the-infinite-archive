// @vitest-environment happy-dom
import type { Trade, TradeRow } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../shared/formatting.js";
import { TradesScreen } from "./TradesScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => {
  class ApiError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "ApiError";
      this.status = status;
    }
  }
  return {
    readApiJson: vi.fn(),
    writeApiJson: vi.fn(),
    parseWire: vi.fn((_schema: unknown, value: unknown) => value),
    ApiError,
  };
});
vi.mock("../api/client.js", async (original) => ({ ...(await original<object>()), ...api }));

const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const tradeA = id(7, 1);
const tradeB = id(7, 2);
const alphaOracle = id(5, 1);
const bravoOracle = id(5, 2);
const charlieOracle = id(5, 3);
const alphaPrinting = id(4, 1);
const bravoPrinting = id(4, 2);
const charliePrinting = id(4, 3);

type Printing = {
  printingId: string;
  setCode: string;
  collectorNumber: string;
  finish: "nonfoil" | "foil";
  price: string | null;
};
type Card = { oracleId: string; canonicalName: string; printings: Printing[] };

const cards: Card[] = [
  {
    oracleId: alphaOracle,
    canonicalName: "Alpha",
    printings: [
      { printingId: alphaPrinting, setCode: "TST", collectorNumber: "1", finish: "nonfoil", price: "10.00" },
      { printingId: alphaPrinting, setCode: "TST", collectorNumber: "1", finish: "foil", price: "20.00" },
    ],
  },
  {
    oracleId: bravoOracle,
    canonicalName: "Bravo",
    printings: [{ printingId: bravoPrinting, setCode: "TST", collectorNumber: "2", finish: "nonfoil", price: "12.00" }],
  },
  {
    oracleId: charlieOracle,
    canonicalName: "Charlie",
    printings: [{ printingId: charliePrinting, setCode: "TST", collectorNumber: "3", finish: "nonfoil", price: null }],
  },
];

const row = (
  printingId: string,
  cardName: string,
  setCode: string,
  collectorNumber: string,
  extra: Partial<TradeRow> = {},
): TradeRow => ({
  printingId,
  finish: "nonfoil",
  quantity: 1,
  customPriceCents: null,
  cardName,
  setCode,
  collectorNumber,
  ...extra,
});

const alphaRow = (extra: Partial<TradeRow> = {}) => row(alphaPrinting, "Alpha", "TST", "1", extra);
const bravoRow = (extra: Partial<TradeRow> = {}) => row(bravoPrinting, "Bravo", "TST", "2", extra);

type Write = { path: string; method: string; body: Record<string, unknown> };

function fakeStore(initial: Trade[]) {
  const state = {
    trades: [...initial].map((trade) => structuredClone(trade)),
    writes: [] as Write[],
    refuse: null as string | null,
    damaged: new Set<string>(),
    clock: 0,
  };
  const touch = () => new Date(Date.UTC(2026, 11, 29, 10, 0, 0) + ++state.clock * 60_000).toISOString();
  const summary = (trade: Trade) => ({
    ...trade,
    giveCount: state.damaged.has(trade.id) ? 0 : trade.give.rows.reduce((sum, item) => sum + item.quantity, 0),
    getCount: state.damaged.has(trade.id) ? 0 : trade.get.rows.reduce((sum, item) => sum + item.quantity, 0),
  });
  const priceVariant = (card: Card, printing: Printing) => ({
    printingId: printing.printingId,
    finish: printing.finish,
    oracleId: card.oracleId,
    comparisonPrice:
      printing.price === null ? { state: "missing" } : { state: "known", amount: printing.price, observationId: 1 },
    textFaces: [
      {
        faceIndex: 0,
        oracleText: { state: "unknown", reason: "unresolved" },
        printedText: { state: "unknown", reason: "unresolved" },
        flavorText: { state: "unknown", reason: "unresolved" },
        oracleSource: { state: "unknown", reason: "unresolved" },
        printingSource: { state: "unknown", reason: "unresolved" },
      },
    ],
  });
  const printingOption = (card: Card, printing: Printing) => ({
    printingId: printing.printingId,
    canonicalName: card.canonicalName,
    setCode: printing.setCode,
    setName: "Test Set",
    collectorNumber: printing.collectorNumber,
    language: "en",
    finish: printing.finish,
    eligible: true,
    images: [],
  });
  api.readApiJson.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://127.0.0.1");
    if (url.pathname === "/api/trades") {
      const trades = [...state.trades]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
        .map(summary);
      return { trades };
    }
    if (url.pathname.startsWith("/api/trades/")) {
      const found = state.trades.find((trade) => url.pathname === `/api/trades/${trade.id}`);
      if (state.damaged.has(url.pathname.slice("/api/trades/".length)))
        throw new api.ApiError("This saved trade is damaged and could not be opened.", 409);
      if (!found) throw new api.ApiError("Trade not found.", 404);
      return structuredClone(found);
    }
    if (url.pathname === "/api/cards/search") {
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      return {
        matches: cards
          .filter((card) => card.canonicalName.toLowerCase().includes(query))
          .map((card) => ({
            oracleId: card.oracleId,
            canonicalName: card.canonicalName,
            matchedName: card.canonicalName,
            matchKind: "primary",
            defaultFinish: "nonfoil",
            preview: {
              printingId: card.printings[0]!.printingId,
              faceIndex: 0,
              setCode: card.printings[0]!.setCode,
              rarity: "common",
            },
          })),
      };
    }
    if (url.pathname === "/api/cards/mana-costs") return { costs: {} };
    if (url.pathname === "/api/cards/printing-picker") {
      const card = cards.find((candidate) => candidate.oracleId === url.searchParams.get("oracleId"));
      if (!card) throw new api.ApiError("Card not found.", 404);
      return { state: "resolved", variants: card.printings.map((printing) => printingOption(card, printing)) };
    }
    if (url.pathname === "/api/cards/printings" && url.searchParams.has("printingIds")) {
      const ids = (url.searchParams.get("printingIds") ?? "").split(",").filter(Boolean);
      return {
        printings: ids.map((printingId) => {
          const variants: ReturnType<typeof priceVariant>[] = [];
          for (const card of cards)
            for (const printing of card.printings)
              if (printing.printingId === printingId) variants.push(priceVariant(card, printing));
          return {
            printingId,
            result: { state: "resolved", variants },
          };
        }),
      };
    }
    if (url.pathname === "/api/cards/printings" && url.searchParams.has("printingId")) {
      const printingId = url.searchParams.get("printingId");
      for (const card of cards)
        for (const printing of card.printings)
          if (printing.printingId === printingId)
            return {
              state: "resolved",
              card: { oracleId: card.oracleId, canonicalName: card.canonicalName },
              variants: card.printings
                .filter((candidate) => candidate.printingId === printingId)
                .map((candidate) => priceVariant(card, candidate)),
            };
      throw new api.ApiError("Printing not found.", 404);
    }
    if (url.pathname === "/api/collection/printing-counts") return { counts: [] };
    throw new Error(`unexpected read ${path}`);
  });
  api.writeApiJson.mockImplementation(
    async (path: string, options: { method: "POST" | "PUT" | "DELETE"; body: Record<string, unknown> }) => {
      const write = { path, method: options.method, body: options.body };
      state.writes.push(write);
      if (options.method === "POST" && path === "/api/trades") {
        const names = new Set(state.trades.map((trade) => trade.name));
        let number = 1;
        while (names.has(`Trade ${number}`)) number++;
        const created: Trade = {
          id: id(7, 10 + state.trades.length),
          name: `Trade ${number}`,
          createdAt: touch(),
          updatedAt: new Date(Date.UTC(2026, 11, 29, 10, 0, 0) + state.clock * 60_000).toISOString(),
          revision: 0,
          give: { rows: [], cashCents: null },
          get: { rows: [], cashCents: null },
        };
        state.trades.push(created);
        return structuredClone(created);
      }
      const trade = state.trades.find((candidate) => path === `/api/trades/${candidate.id}`);
      if (!trade) throw new api.ApiError("Trade not found.", 404);
      if (options.method === "PUT") {
        if (state.refuse) throw new api.ApiError(state.refuse, 400);
        if (options.body.expectedRevision !== trade.revision)
          throw new api.ApiError("This trade changed in another window.", 409);
        Object.assign(trade, {
          name: options.body.name,
          give: structuredClone(options.body.give),
          get: structuredClone(options.body.get),
          revision: trade.revision + 1,
          updatedAt: touch(),
        });
        return structuredClone(trade);
      }
      if (options.method === "DELETE") {
        state.trades = state.trades.filter((candidate) => candidate !== trade);
        return undefined;
      }
      throw new Error(`unexpected write ${options.method} ${path}`);
    },
  );
  return state;
}

const trade = (n: number, name: string, extra: Partial<Trade> = {}): Trade => ({
  id: n === 1 ? tradeA : tradeB,
  name,
  createdAt: "2026-12-29T10:00:00.000Z",
  updatedAt: "2026-12-29T10:00:00.000Z",
  revision: 1,
  give: { rows: [], cashCents: null },
  get: { rows: [], cashCents: null },
  ...extra,
});

const wait = (ms: number) =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  });
const settle = () => wait(15);
const saveSettle = () => wait(500);

describe("trades screen", () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = async (tradeId?: string, active = true) => {
    await act(async () => root.render(<TradesScreen writeToken="t" active={active} tradeId={tradeId} />));
    await settle();
  };
  const follow = async () => {
    await settle();
    const opened = /^#trades\/([0-9a-f-]{36})$/u.exec(window.location.hash);
    await render(opened?.[1]);
  };
  const side = (sideKey: "give" | "get") => container.querySelector<HTMLElement>(`[data-trade-side="${sideKey}"]`)!;
  const sideButton = (sideKey: "give" | "get", name: string) =>
    [...side(sideKey).querySelectorAll<HTMLButtonElement>("button")].find(
      (element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === name,
    );
  const button = (name: string, within: ParentNode = document) =>
    [...within.querySelectorAll<HTMLButtonElement>('button, [role="menuitem"]')].find(
      (element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === name,
    );
  const click = async (element: HTMLElement | undefined | null) => {
    if (!element) throw new Error("Element not found");
    await act(async () => element.click());
    await settle();
  };
  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const keyDown = (field: HTMLElement, key: string) =>
    act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  const openRowMenu = async (sideKey: "give" | "get", name: string, action: string) => {
    const rowElement = [...side(sideKey).querySelectorAll<HTMLElement>(".trade-row")].find((element) =>
      element.textContent?.includes(name),
    )!;
    await click(rowElement.querySelector<HTMLButtonElement>(".deck-box-menu__trigger"));
    await click(button(action, document.querySelector<HTMLElement>(".deck-context-menu")!));
  };
  const addCard = async (sideKey: "give" | "get", query: string, name: string) => {
    await click(sideButton(sideKey, "Add card"));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Add a card"]')!;
    expect(dialog).toBeTruthy();
    const input = dialog.querySelector<HTMLInputElement>("#trade-card-search")!;
    await type(input, query);
    await wait(250);
    const result = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((element) =>
      element.textContent?.includes(name),
    )!;
    await click(result);
    const picker = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Change printing"]')!;
    expect(picker).toBeTruthy();
    await settle();
    const choose = [...picker.querySelectorAll<HTMLButtonElement>("button")].find((element) =>
      (element.getAttribute("aria-label") ?? "").startsWith("Choose "),
    )!;
    await click(choose);
    await settle();
  };
  const alerts = () =>
    [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent).join("\n");

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    window.location.hash = "";
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    window.localStorage.clear();
    delete (window as { archiveShell?: unknown }).archiveShell;
  });

  it("creates a trade, adds cards to both sides, totals them, edits quantity and own price", async () => {
    const store = fakeStore([]);
    await render();
    expect(container.querySelector("h1")?.textContent).toBe("Trades");
    expect(container.textContent).toContain("No trades yet");
    expect(container.textContent).toContain("A trade never changes your binders.");
    await click(button("New trade"));
    expect(store.writes[0]).toMatchObject({ path: "/api/trades", method: "POST", body: {} });
    expect(window.location.hash).toMatch(/^#trades\/[0-9a-f-]{36}$/u);
    await follow();
    expect(container.querySelector("h1")?.textContent).toBe("Trade 1");

    await addCard("give", "Al", "Alpha");
    expect(side("give").textContent).toContain("Alpha");
    expect(side("give").textContent).toContain("TST 1");
    expect(document.activeElement).toBe(sideButton("give", "Add card"));
    await addCard("get", "Br", "Bravo");
    expect(side("get").textContent).toContain("Bravo");
    await settle();
    expect(container.querySelector('[aria-label="You give total"]')?.textContent).toBe("$10.00");
    expect(container.querySelector('[aria-label="You get total"]')?.textContent).toBe("$12.00");
    expect(container.querySelector(".trade-summary")?.textContent).toContain("You get $2.00 more");

    await addCard("give", "Al", "Alpha");
    expect(side("give").querySelector('[aria-label="Alpha quantity"]')?.textContent).toBe("2");
    await settle();
    expect(container.querySelector(".trade-summary")?.textContent).toContain("You give $8.00 more");

    const increase = sideButton("give", "Increase Alpha quantity")!;
    await act(async () => {
      increase.click();
      increase.click();
    });
    expect(side("give").querySelector('[aria-label="Alpha quantity"]')?.textContent).toBe("4");
    await click(sideButton("give", "Decrease Alpha quantity"));
    expect(side("give").querySelector('[aria-label="Alpha quantity"]')?.textContent).toBe("3");

    await openRowMenu("give", "Alpha", "Set your own price");
    const price = side("give").querySelector<HTMLInputElement>('[aria-label="Price per copy for Alpha"]')!;
    await type(price, "abc");
    expect(side("give").querySelector('[role="alert"]')?.textContent).toContain("Enter a price");
    await saveSettle();
    expect(store.trades[0]!.give.rows[0]!.customPriceCents).toBeNull();
    await type(price, "5.25");
    expect(side("give").querySelector('[role="alert"]')).toBeNull();
    await keyDown(price, "Enter");
    await saveSettle();
    expect(store.trades[0]!.give.rows[0]!.customPriceCents).toBe(525);
    expect(side("give").textContent).toContain("Your price");
    expect(side("give").textContent).toContain("$15.75");
    expect(container.querySelector(".trade-summary")?.textContent).toContain("You give $3.75 more");

    await openRowMenu("give", "Alpha", "Set your own price");
    const again = side("give").querySelector<HTMLInputElement>('[aria-label="Price per copy for Alpha"]')!;
    await type(again, "");
    await keyDown(again, "Enter");
    await saveSettle();
    expect(store.trades[0]!.give.rows[0]!.customPriceCents).toBeNull();
    expect(side("give").textContent).not.toContain("Your price");
    expect(side("give").textContent).toContain("$30.00");

    await openRowMenu("give", "Alpha", "Set your own price");
    const cancelled = side("give").querySelector<HTMLInputElement>('[aria-label="Price per copy for Alpha"]')!;
    await type(cancelled, "7");
    await keyDown(cancelled, "Escape");
    await saveSettle();
    expect(store.trades[0]!.give.rows[0]!.customPriceCents).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Alpha options");
  });

  it("removes a row with Undo and clears both sides through the confirm dialog", async () => {
    const store = fakeStore([
      trade(1, "Trade 1", {
        give: { rows: [alphaRow({ quantity: 1 })], cashCents: 500 },
        get: { rows: [bravoRow({ quantity: 1 })], cashCents: null },
      }),
    ]);
    await render(tradeA);
    await openRowMenu("give", "Alpha", "Remove");
    expect(side("give").textContent).not.toContain("Alpha");
    const notice = container.querySelector<HTMLElement>(".deck-undo-toast")!;
    expect(notice.textContent).toContain("Removed Alpha.");
    await click(button("Undo", notice));
    expect(side("give").textContent).toContain("Alpha");
    await saveSettle();
    expect(store.trades[0]!.give.rows).toHaveLength(1);

    await click(button("Trade actions"));
    await click(button("Clear all cards", document.querySelector<HTMLElement>(".deck-context-menu")!));
    let dialog = document.querySelector<HTMLElement>("dialog")!;
    expect(dialog.querySelector("h2")?.textContent).toBe("Clear all cards?");
    expect(dialog.textContent).toContain("Both sides will be empty.");
    await click(button("Cancel", dialog));
    expect(side("give").textContent).toContain("Alpha");
    await click(button("Trade actions"));
    await click(button("Clear all cards", document.querySelector<HTMLElement>(".deck-context-menu")!));
    dialog = document.querySelector<HTMLElement>("dialog")!;
    await click(button("Clear", dialog));
    expect(side("give").textContent).not.toContain("Alpha");
    expect(side("get").textContent).not.toContain("Bravo");
    expect(side("give").querySelector<HTMLInputElement>('[aria-label="You give cash"]')?.value).toBe("");
    await saveSettle();
    expect(store.trades[0]!.give).toEqual({ rows: [], cashCents: null });
    expect(store.trades[0]!.get).toEqual({ rows: [], cashCents: null });
  });

  it("renames and deletes from the open trade", async () => {
    const store = fakeStore([trade(1, "Trade 1")]);
    await render(tradeA);
    await click(button("Edit trade name"));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Trade name"]')!;
    await type(input, "Commander night");
    await keyDown(input, "Enter");
    expect(container.querySelector("h1")?.textContent).toBe("Commander night");
    await saveSettle();
    expect(store.trades[0]!.name).toBe("Commander night");

    await click(button("Trade actions"));
    await click(button("Rename", document.querySelector<HTMLElement>(".deck-context-menu")!));
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Trade name"]')?.value).toBe("Commander night");
    await keyDown(container.querySelector<HTMLInputElement>('input[aria-label="Trade name"]')!, "Escape");

    await click(button("Trade actions"));
    await click(button("Delete", document.querySelector<HTMLElement>(".deck-context-menu")!));
    let dialog = document.querySelector<HTMLElement>("dialog")!;
    expect(dialog.querySelector("h2")?.textContent).toBe("Delete trade?");
    expect(dialog.textContent).toContain("Commander night");
    await click(button("Cancel", dialog));
    expect(store.trades).toHaveLength(1);
    await click(button("Trade actions"));
    await click(button("Delete", document.querySelector<HTMLElement>(".deck-context-menu")!));
    dialog = document.querySelector<HTMLElement>("dialog")!;
    await click(button("Delete", dialog));
    await settle();
    expect(store.trades).toHaveLength(0);
    expect(window.location.hash).toBe("#trades");
    await follow();
    expect(container.textContent).toContain("No trades yet");
  });

  it("lists newest changes first and renames and deletes from the list menu", async () => {
    const store = fakeStore([
      trade(1, "Old trade", {
        updatedAt: "2026-12-29T10:00:00.000Z",
        give: { rows: [alphaRow({ quantity: 3 })], cashCents: null },
        get: { rows: [bravoRow({ quantity: 2 })], cashCents: null },
      }),
      trade(2, "New trade", { updatedAt: "2026-12-29T11:00:00.000Z" }),
    ]);
    await render();
    const rows = [...container.querySelectorAll<HTMLElement>(".trade-list-row")];
    expect(rows.map((element) => element.querySelector(".trade-list-name")?.textContent)).toEqual([
      "New trade",
      "Old trade",
    ]);
    expect(rows[1]!.textContent).toContain("3 cards for 2 cards");
    expect(rows[1]!.textContent).toContain(formatDateTime("2026-12-29T10:00:00.000Z"));

    await click(button("New trade options"));
    await click(button("Rename", document.querySelector<HTMLElement>(".deck-context-menu")!));
    const dialog = document.querySelector<HTMLElement>("dialog")!;
    expect(dialog.querySelector("h2")?.textContent).toBe("Rename trade");
    const name = dialog.querySelector<HTMLInputElement>("input")!;
    await type(name, "Renamed trade");
    await click(button("Save", dialog));
    await settle();
    expect(store.trades.find((item) => item.id === tradeB)?.name).toBe("Renamed trade");
    expect(container.querySelector(".trade-list-row")?.textContent).toContain("Renamed trade");

    const firstRow = container.querySelector<HTMLButtonElement>(".trade-list-row")!;
    await act(
      async () =>
        void firstRow.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })),
    );
    await click(button("Delete", document.querySelector<HTMLElement>(".deck-context-menu")!));
    const confirm = document.querySelector<HTMLElement>("dialog")!;
    expect(confirm.querySelector("h2")?.textContent).toBe("Delete trade?");
    expect(confirm.textContent).toContain("Renamed trade");
    await click(button("Delete", confirm));
    await settle();
    expect(store.trades).toHaveLength(1);
    expect(container.querySelectorAll(".trade-list-row")).toHaveLength(1);
    expect((document.activeElement as HTMLElement).dataset.tradeId).toBe(tradeA);
  });

  it("keeps a failed save with its edits when leaving the screen and returning", async () => {
    const store = fakeStore([trade(1, "Trade 1", { give: { rows: [alphaRow()], cashCents: null } })]);
    await render(tradeA);
    store.refuse = "The disk is full.";
    await click(sideButton("give", "Increase Alpha quantity"));
    await saveSettle();
    expect(alerts()).toContain("Not saved: The disk is full.");
    expect(side("give").querySelector('[aria-label="Alpha quantity"]')?.textContent).toBe("2");
    expect(store.trades[0]!.give.rows[0]!.quantity).toBe(1);
    await render(tradeA, false);
    await render(tradeA, true);
    expect(side("give").querySelector('[aria-label="Alpha quantity"]')?.textContent).toBe("2");
    expect(alerts()).toContain("Not saved: The disk is full.");
    store.refuse = null;
    await click(button("Try again", container.querySelector<HTMLElement>('[role="alert"]')!));
    await saveSettle();
    expect(store.trades[0]!.give.rows[0]!.quantity).toBe(2);
    expect(alerts()).not.toContain("Not saved");
  });

  it("moves from trade A to trade B across Home while the screen stays mounted", async () => {
    fakeStore([
      trade(1, "First trade", { give: { rows: [alphaRow()], cashCents: null } }),
      trade(2, "Second trade", { give: { rows: [bravoRow()], cashCents: null } }),
    ]);
    await render(tradeA);
    expect(container.querySelector("h1")?.textContent).toBe("First trade");
    expect(side("give").textContent).toContain("Alpha");
    await render(undefined, false);
    await render(tradeB);
    expect(container.querySelector("h1")?.textContent).toBe("Second trade");
    expect(side("give").textContent).toContain("Bravo");
    expect(side("give").textContent).not.toContain("Alpha");
  });

  it("shows a damaged trade's own message with a way back to the list", async () => {
    const store = fakeStore([trade(1, "Damaged trade")]);
    store.damaged.add(tradeA);
    await render(tradeA);
    expect(container.textContent).toContain("This saved trade is damaged and could not be opened.");
    expect(container.textContent).not.toContain("changed in another window");
    await click(button("See all trades"));
    expect(window.location.hash).toBe("#trades");
    await follow();
    expect(container.textContent).toContain("0 cards for 0 cards");
  });
});
