import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectionPublicationChangedEvent } from "../collection/collection-publication-signal.js";
import { wishlistHash } from "../navigation.js";
import type { ChatAnswer, ChatBlock, ChatContext } from "./answer-types.js";
import type { ChatChange } from "./intent.js";
import { changeWishlist, makeWishlist, renameWishlist } from "./wishlist-changes.js";

const oracle = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const printing = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const wishlistId = (number: number) => `70000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const itemId = (number: number) => `40000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const snapshot = "30000000-0000-4000-8000-000000000001";
const stamp = "2026-11-01T00:00:00.000Z";
const REVIEW = {
  version: 1,
  storeId: "fixture",
  generationId: "generation",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: snapshot,
};

type CardFixture = { number: number; name: string; price?: string; manaCost?: string; typeLine?: string };
const CARDS: CardFixture[] = [
  { number: 1, name: "Opt" },
  { number: 2, name: "Terror of the Peaks", price: "28.93" },
  { number: 3, name: "Ponder", price: "0.24" },
  { number: 4, name: "Mind Stone", price: "0.10" },
  { number: 5, name: "Seven Dwarves", price: "0.15" },
  { number: 6, name: "Lightning Bolt", price: "1.25" },
  { number: 7, name: "Firebolt", price: "0.20" },
];
const DEFAULT_PRICE: Record<number, string> = {
  1: "0.50",
  2: "28.93",
  3: "0.24",
  4: "0.10",
  5: "0.15",
  6: "1.25",
  7: "0.20",
};

type ItemRow = {
  itemId: string;
  oracleId: string;
  name: string;
  quantity: number;
  printingId: string | null;
  finish: "nonfoil" | "foil" | null;
  note: string;
  createdAt: string;
  updatedAt: string;
};
type ListRow = {
  wishlistId: string;
  name: string;
  accentColor: null;
  coverImage: null;
  revision: number;
  createdAt: string;
  updatedAt: string | null;
  items: ItemRow[];
  labels: Record<string, { setCode: string; collectorNumber: string }>;
};
type SeedItem = {
  oracle: number;
  name?: string;
  quantity?: number;
  printingId?: string | null;
  finish?: "nonfoil" | "foil" | null;
};
type Failure = {
  match: (method: string, path: string, body: Record<string, unknown> | undefined) => boolean;
  status?: number;
  message?: string;
  network?: boolean;
  before?: () => void;
};
type Write = { method: string; path: string; body: Record<string, unknown> };
type State = {
  lists: ListRow[];
  nextList: number;
  nextItem: number;
  writes: Write[];
  requests: string[];
  failures: Failure[];
};

const state: State = { lists: [], nextList: 1, nextItem: 1, writes: [], requests: [], failures: [] };
let dispatch: ReturnType<typeof vi.fn>;

const cardByOracle = (oracleId: string) => CARDS.find((card) => oracle(card.number) === oracleId);

function addList(name: string, items: SeedItem[] = []): ListRow {
  const number = state.nextList++;
  const row: ListRow = {
    wishlistId: wishlistId(number),
    name,
    accentColor: null,
    coverImage: null,
    revision: 1,
    createdAt: stamp,
    updatedAt: null,
    items: items.map((entry) => ({
      itemId: itemId(state.nextItem++),
      oracleId: oracle(entry.oracle),
      name: entry.name ?? CARDS.find((card) => card.number === entry.oracle)!.name,
      quantity: entry.quantity ?? 1,
      printingId: entry.printingId ?? null,
      finish: entry.finish ?? null,
      note: "",
      createdAt: stamp,
      updatedAt: stamp,
    })),
    labels: {},
  };
  state.lists.push(row);
  return row;
}

function baseSummary(list: ListRow) {
  return {
    wishlistId: list.wishlistId,
    name: list.name,
    accentColor: list.accentColor,
    coverImage: list.coverImage,
    revision: list.revision,
    createdAt: list.createdAt,
    updatedAt: list.updatedAt,
    entries: list.items.length,
    copies: list.items.reduce((total, item) => total + item.quantity, 0),
    value: { currency: "USD", amount: null, unknownPrices: list.items.length },
  };
}
const summary = (list: ListRow) => ({ ...baseSummary(list), fallbackImage: null });
const detail = (list: ListRow) => ({
  ...baseSummary(list),
  items: list.items,
  printingLabels: list.labels,
  facts: [],
  owned: {},
  catalogReview: REVIEW,
});

const picker = (card: CardFixture) => ({
  state: "resolved",
  faces: [
    {
      faceIndex: 0,
      name: card.name,
      manaCost: card.manaCost ?? "{U}",
      typeLine: card.typeLine ?? "Instant",
      power: null,
      toughness: null,
      loyalty: null,
      defense: null,
      oracleText: null,
    },
  ],
  variants: [
    {
      printingId: printing(card.number),
      canonicalName: card.name,
      setCode: "tst",
      setName: "Test set",
      collectorNumber: String(card.number),
      language: "en",
      finish: "nonfoil",
      eligible: true,
      comparisonPrice: {
        state: "known",
        amount: card.price ?? DEFAULT_PRICE[card.number] ?? "0.50",
        observationId: 1,
      },
    },
  ],
});

function installServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      state.requests.push(url);
      const parsed = new URL(url, "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

      if (parsed.pathname === "/api/cards/search") {
        const query = (parsed.searchParams.get("q") ?? "").toLowerCase();
        const matches = CARDS.filter(
          (card) => card.name.toLowerCase() === query || card.name.toLowerCase().includes(query),
        ).map((card) => ({
          oracleId: oracle(card.number),
          canonicalName: card.name,
          matchedName: card.name,
          matchKind: "primary",
          sourceSnapshotId: snapshot,
        }));
        return Response.json({ query, matches });
      }
      if (parsed.pathname === "/api/cards/printing-picker") {
        const card = cardByOracle(parsed.searchParams.get("oracleId") ?? "");
        if (!card) return Response.json({ state: "unresolved" }, { status: 404 });
        return Response.json(picker(card));
      }
      if (parsed.pathname === "/api/collection/printing-counts") return Response.json({ counts: [] });

      if (method !== "GET") state.writes.push({ method, path: parsed.pathname, body: body ?? {} });
      const failure = state.failures.findIndex((entry) => entry.match(method, parsed.pathname, body));
      if (failure >= 0) {
        const entry = state.failures.splice(failure, 1)[0]!;
        entry.before?.();
        if (entry.network) throw new TypeError("Failed to fetch");
        return Response.json({ error: entry.message ?? "Failed" }, { status: entry.status ?? 500 });
      }

      if (parsed.pathname === "/api/wishlists" && method === "GET")
        return Response.json({ wishlists: state.lists.map(summary), catalogReview: REVIEW });
      if (parsed.pathname === "/api/wishlists" && method === "POST") {
        const name = String(body?.name ?? "");
        if (state.lists.some((list) => list.name.toLowerCase() === name.toLowerCase()))
          return Response.json({ error: "Another wishlist already uses that name." }, { status: 409 });
        if (!name || [...name].length > 100)
          return Response.json({ error: "Wishlist request is invalid" }, { status: 400 });
        const created = addList(name);
        created.revision = 0;
        return Response.json(detail(created));
      }

      const listMatch = /^\/api\/wishlists\/([^/]+)$/u.exec(parsed.pathname);
      if (listMatch) {
        const list = state.lists.find((entry) => entry.wishlistId === listMatch[1]);
        if (!list) return Response.json({ error: "Wishlist not found." }, { status: 404 });
        if (method === "GET") return Response.json(detail(list));
        if (method === "PATCH") {
          if (body?.expectedRevision !== list.revision)
            return Response.json(
              { error: "The wishlist changed after it was read. Reload it and try again." },
              { status: 409 },
            );
          const name = String(body?.name ?? "");
          if (
            state.lists.some(
              (other) => other.wishlistId !== list.wishlistId && other.name.toLowerCase() === name.toLowerCase(),
            )
          )
            return Response.json({ error: "Another wishlist already uses that name." }, { status: 409 });
          list.name = name;
          list.revision += 1;
          list.updatedAt = stamp;
          return Response.json(detail(list));
        }
      }

      const itemsMatch = /^\/api\/wishlists\/([^/]+)\/items$/u.exec(parsed.pathname);
      if (itemsMatch && method === "POST") {
        const list = state.lists.find((entry) => entry.wishlistId === itemsMatch[1]);
        if (!list) return Response.json({ error: "Wishlist not found." }, { status: 404 });
        if (body?.expectedRevision !== list.revision)
          return Response.json(
            { error: "The wishlist changed after it was read. Reload it and try again." },
            { status: 409 },
          );
        const oracleId = String(body?.oracleId ?? "");
        const printingId = (body?.printingId as string | null | undefined) ?? null;
        const finish = (body?.finish as ItemRow["finish"] | undefined) ?? null;
        const quantity = Number(body?.quantity ?? 1);
        const existing = list.items.find(
          (item) => item.oracleId === oracleId && item.printingId === printingId && item.finish === finish,
        );
        if (existing) existing.quantity += quantity;
        else
          list.items.push({
            itemId: itemId(state.nextItem++),
            oracleId,
            name: cardByOracle(oracleId)?.name ?? oracleId,
            quantity,
            printingId,
            finish,
            note: "",
            createdAt: stamp,
            updatedAt: stamp,
          });
        list.revision += 1;
        return Response.json(detail(list));
      }

      const itemMatch = /^\/api\/wishlists\/([^/]+)\/items\/([^/]+)$/u.exec(parsed.pathname);
      if (itemMatch) {
        const list = state.lists.find((entry) => entry.wishlistId === itemMatch[1]);
        if (!list) return Response.json({ error: "Wishlist not found." }, { status: 404 });
        if (body?.expectedRevision !== list.revision)
          return Response.json(
            { error: "The wishlist changed after it was read. Reload it and try again." },
            { status: 409 },
          );
        if (method === "PATCH") {
          const item = list.items.find((entry) => entry.itemId === itemMatch[2]);
          if (!item) return Response.json({ error: "Wishlist item not found." }, { status: 404 });
          item.quantity = Number(body?.quantity ?? item.quantity);
        } else if (method === "DELETE") {
          list.items = list.items.filter((entry) => entry.itemId !== itemMatch[2]);
        }
        list.revision += 1;
        return Response.json(detail(list));
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }),
  );
}

const context = (overrides: Partial<ChatContext> = {}): ChatContext => ({
  place: null,
  cards: [],
  compared: null,
  signal: new AbortController().signal,
  writeToken: "token",
  deckEditor: null,
  ...overrides,
});

const addChange = (name: string, count: number | null = 1, phrase?: string): ChatChange => ({
  op: "add",
  card: { by: "name", name },
  count,
  ...(phrase ? { phrase } : {}),
});
const setChange = (name: string, count: number | null): ChatChange => ({
  op: "set",
  card: { by: "name", name },
  count,
});
const removeChange = (name: string, count: number | null = null): ChatChange => ({
  op: "remove",
  card: { by: "name", name },
  count,
});

function block<T extends ChatBlock["kind"]>(answer: ChatAnswer, kind: T): Extract<ChatBlock, { kind: T }> {
  const found = answer.blocks.find((entry) => entry.kind === kind);
  if (!found || found.kind !== kind) throw new Error(`missing ${kind} block: ${JSON.stringify(answer.blocks)}`);
  return found as Extract<ChatBlock, { kind: T }>;
}
const textOf = (answer: ChatAnswer) =>
  answer.blocks.flatMap((entry) => (entry.kind === "text" ? [entry.text] : [])).join("\n");
const hasBlock = (answer: ChatAnswer, kind: ChatBlock["kind"]) => answer.blocks.some((entry) => entry.kind === kind);
const runReview = async (answer: ChatAnswer) => block(answer, "review").run();
const runUndo = async (answer: ChatAnswer) => block(answer, "undo").run();
const choicesOf = (answer: ChatAnswer) => block(answer, "choices").choices;

function itemWrites() {
  return state.writes.filter((write) => write.path.endsWith("/items"));
}

beforeEach(() => {
  state.lists = [];
  state.nextList = 1;
  state.nextItem = 1;
  state.writes = [];
  state.requests = [];
  state.failures = [];
  dispatch = vi.fn();
  vi.stubGlobal("window", { dispatchEvent: dispatch } as unknown as Window & typeof globalThis);
  installServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("target choice", () => {
  it("uses the open wishlist when none is named, adds at once, and Undo deletes it", async () => {
    addList("Trade");
    const upgrades = addList("Big Upgrades");
    const answer = await changeWishlist(
      null,
      [addChange("Terror of the Peaks")],
      context({ place: { kind: "wishlist", wishlistId: upgrades.wishlistId } }),
    );
    expect(textOf(answer)).toBe("Added Terror of the Peaks ($28.93) to the wishlist Big Upgrades.");
    expect(block(answer, "link")).toEqual({
      kind: "link",
      label: "Open wishlist",
      hash: wishlistHash(upgrades.wishlistId),
    });
    expect(itemWrites()).toHaveLength(1);
    expect(itemWrites()[0]).toMatchObject({
      method: "POST",
      path: `/api/wishlists/${upgrades.wishlistId}/items`,
      body: {
        expectedRevision: 1,
        oracleId: oracle(2),
        quantity: 1,
        printingId: null,
        finish: null,
      },
    });
    expect(dispatch).toHaveBeenCalled();
    expect((dispatch.mock.calls[0]![0] as Event).type).toBe(collectionPublicationChangedEvent);
    expect(upgrades.items).toHaveLength(1);

    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("Undone.");
    expect(upgrades.items).toEqual([]);
    expect(state.writes.some((write) => write.method === "DELETE")).toBe(true);
  });

  it("uses the only wishlist when none is open", async () => {
    const trade = addList("Trade");
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe("Added Opt ($0.50) to the wishlist Trade.");
    expect(itemWrites()[0]?.path).toBe(`/api/wishlists/${trade.wishlistId}/items`);
  });

  it("asks which wishlist with at most eight name-filled chips", async () => {
    const changes = [addChange("Opt")];
    for (let index = 1; index <= 10; index += 1) addList(`List ${index}`);
    const answer = await changeWishlist(null, changes, context());
    expect(textOf(answer)).toBe("Which wishlist?");
    const choices = choicesOf(answer);
    expect(choices).toHaveLength(8);
    expect(choices[0]).toEqual({
      label: "List 1",
      intent: { kind: "change", target: { kind: "wishlist", name: "List 1" }, changes },
    });
    expect(state.writes).toEqual([]);
    expect(state.requests.some((url) => url.includes("/api/cards/search"))).toBe(false);
  });

  it("offers to make a wishlist when none exist", async () => {
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe("You have no wishlist yet.");
    expect(choicesOf(answer)).toEqual([
      { label: "Make a wishlist called Wishlist", intent: { kind: "makeWishlist", name: "Wishlist" } },
    ]);
    expect(state.writes).toEqual([]);
  });
});

describe("card resolution", () => {
  it("resolves every card before writing and asks which card when unclear", async () => {
    addList("Trade");
    const changes: ChatChange[] = [addChange("Opt"), addChange("Bolt")];
    const answer = await changeWishlist(null, changes, context());
    expect(textOf(answer)).toBe("Which card do you mean?");
    const choices = choicesOf(answer);
    expect(choices.map((choice) => choice.label)).toEqual(["Lightning Bolt", "Firebolt"]);
    expect(choices[0]!.intent).toEqual({
      kind: "change",
      target: { kind: "wishlist", name: "Trade" },
      changes: [
        changes[0],
        {
          op: "add",
          card: {
            by: "id",
            oracleId: oracle(6),
            name: "Lightning Bolt",
            printingId: printing(6),
            finish: "nonfoil",
          },
          count: 1,
        },
      ],
    });
    expect(state.writes).toEqual([]);
  });

  it("writes nothing when any card is missing", async () => {
    addList("Trade");
    const answer = await changeWishlist(null, [addChange("Opt"), addChange("Missing")], context());
    expect(textOf(answer)).toBe("No card matches “Missing”.");
    expect(answer.foundNothing).toBe(true);
    expect(state.writes).toEqual([]);
  });

  it("counts one when the phrase matches the card name", async () => {
    addList("Trade");
    const answer = await changeWishlist(
      null,
      [{ op: "add", card: { by: "name", name: "Dwarves" }, count: 7, phrase: "Seven Dwarves" }],
      context(),
    );
    expect(textOf(answer)).toBe("Added Seven Dwarves ($0.15) to the wishlist Trade.");
    expect(itemWrites()[0]?.body.quantity).toBe(1);
  });

  it("asks which card when the last card is unavailable", async () => {
    addList("Trade");
    const answer = await changeWishlist(null, [{ op: "add", card: { by: "last" }, count: 1 }], context());
    expect(textOf(answer)).toBe("Which card do you mean?");
    expect(answer.foundNothing).toBeUndefined();
    expect(state.writes).toEqual([]);
  });
});

describe("adding", () => {
  it("adds a count over one and Undo deletes the new entry", async () => {
    const trade = addList("Trade");
    const answer = await changeWishlist(null, [addChange("Opt", 2)], context());
    expect(textOf(answer)).toBe("Added 2 × Opt ($0.50) to the wishlist Trade.");
    expect(itemWrites()[0]?.body).toMatchObject({ quantity: 2, printingId: null, finish: null });
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("Undone.");
    expect(trade.items).toEqual([]);
  });

  it("adds to an existing entry, says the new quantity, and Undo restores it", async () => {
    const trade = addList("Trade", [{ oracle: 1, quantity: 2 }]);
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe("“Opt” is already on “Trade”. Quantity is now 3.");
    expect(itemWrites()[0]?.body.quantity).toBe(1);
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("Undone.");
    expect(trade.items[0]?.quantity).toBe(2);
    const undoWrite = state.writes.find((write) => write.method === "PATCH");
    expect(undoWrite?.body).toMatchObject({ quantity: 2, expectedRevision: 2 });
  });

  it("keeps a by-id printing and finish, and stands for any printing by name", async () => {
    addList("Trade");
    const byId = await changeWishlist(
      null,
      [
        {
          op: "add",
          card: { by: "id", oracleId: oracle(1), name: "Opt", printingId: printing(2), finish: "foil" },
          count: 1,
        },
      ],
      context(),
    );
    expect(textOf(byId)).toContain("Added Opt");
    expect(itemWrites()[0]?.body).toMatchObject({ printingId: printing(2), finish: "foil" });
    await changeWishlist(null, [addChange("Ponder")], context());
    expect(itemWrites()[1]?.body).toMatchObject({ printingId: null, finish: null });
  });

  it("runs several adds one after the other and Undo undoes all the added ones", async () => {
    const trade = addList("Trade");
    const answer = await changeWishlist(null, [addChange("Opt"), addChange("Ponder")], context());
    expect(textOf(answer)).toBe("Added Opt ($0.50) to the wishlist Trade. Added Ponder ($0.24) to the wishlist Trade.");
    expect(itemWrites().map((write) => write.body.expectedRevision)).toEqual([1, 2]);
    expect(trade.items).toHaveLength(2);
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("Undone.");
    expect(trade.items).toEqual([]);
    expect(state.writes.filter((write) => write.method === "DELETE")).toHaveLength(2);
  });

  it("reports which adds survived a failure in the middle and Undo undoes them", async () => {
    const trade = addList("Trade");
    state.failures.push({
      match: (method, path, body) => method === "POST" && path.endsWith("/items") && body?.oracleId === oracle(3),
      status: 500,
      message: "The disk is full.",
    });
    const answer = await changeWishlist(
      null,
      [addChange("Opt"), addChange("Ponder"), addChange("Mind Stone")],
      context(),
    );
    expect(textOf(answer)).toBe(
      "Added Opt ($0.50) to the wishlist Trade. Ponder was not added. Mind Stone was not added. The disk is full.",
    );
    expect(block(answer, "undo")).toBeTruthy();
    expect(trade.items.map((item) => item.name)).toEqual(["Opt"]);
    expect(itemWrites()).toHaveLength(2);
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("Undone.");
    expect(trade.items).toEqual([]);
  });

  it("retries once after a 409 when only the review moved", async () => {
    addList("Trade");
    state.failures.push({
      match: (method, path) => method === "POST" && path.endsWith("/items"),
      status: 409,
      message: "The card data changed. Try again.",
    });
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe("Added Opt ($0.50) to the wishlist Trade.");
    expect(itemWrites()).toHaveLength(2);
    expect(state.requests.filter((url) => url === `/api/wishlists/${wishlistId(1)}`)).toHaveLength(2);
  });

  it("does not retry a 409 when the list revision moved", async () => {
    const trade = addList("Trade");
    state.failures.push({
      match: (method, path) => method === "POST" && path.endsWith("/items"),
      status: 409,
      message: "The wishlist changed after it was read. Reload it and try again.",
      before: () => {
        trade.revision += 1;
      },
    });
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe(
      "Nothing was changed. The wishlist changed after it was read. Reload it and try again.",
    );
    expect(hasBlock(answer, "undo")).toBe(false);
    expect(trade.items).toEqual([]);
  });

  it("says nothing was undone when Undo finds the list changed", async () => {
    const trade = addList("Trade");
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    trade.revision = 9;
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("The wishlist changed since, so nothing was undone.");
    expect(trade.items).toHaveLength(1);
  });
});

describe("set and remove", () => {
  it("sets a higher count at once like an add with Undo", async () => {
    const trade = addList("Trade", [{ oracle: 1, quantity: 1 }]);
    const answer = await changeWishlist(null, [setChange("Opt", 3)], context());
    expect(textOf(answer)).toBe("“Opt” is already on “Trade”. Quantity is now 3.");
    expect(itemWrites()[0]?.body).toMatchObject({ quantity: 2, printingId: null, finish: null });
    await runUndo(answer);
    expect(trade.items[0]?.quantity).toBe(1);
  });

  it("sets a card not on the list by adding that many at once", async () => {
    addList("Trade");
    const answer = await changeWishlist(null, [setChange("Opt", 2)], context());
    expect(textOf(answer)).toBe("Added 2 × Opt ($0.50) to the wishlist Trade.");
    expect(itemWrites()[0]?.body).toMatchObject({ quantity: 2 });
  });

  it("shows a review for lowering a count and applies it only on run", async () => {
    const trade = addList("Trade", [{ oracle: 1, quantity: 3 }]);
    const answer = await changeWishlist(null, [setChange("Opt", 1)], context());
    expect(state.writes).toEqual([]);
    const review = block(answer, "review");
    expect(review.title).toBe("Change Trade?");
    expect(review.confirm).toBe("Change wishlist");
    expect(review.rows).toHaveLength(1);
    expect(review.rows[0]).toMatchObject({ delta: "3 → 1", label: "Opt", card: { name: "Opt", price: "$0.50" } });
    const done = await runReview(answer);
    expect(textOf(done)).toBe("Set Opt to 1 on Trade.");
    expect(trade.items[0]?.quantity).toBe(1);
    const write = state.writes.find((entry) => entry.method === "PATCH");
    expect(write?.body).toMatchObject({ quantity: 1, expectedRevision: 1 });
  });

  it("writes nothing when the review's revision moved", async () => {
    const trade = addList("Trade", [{ oracle: 1, quantity: 3 }]);
    const answer = await changeWishlist(null, [setChange("Opt", 1)], context());
    trade.revision = 4;
    const done = await runReview(answer);
    expect(textOf(done)).toBe("The wishlist changed since. Ask again.");
    expect(trade.items[0]?.quantity).toBe(3);
    expect(state.writes).toEqual([]);
  });

  it("says when a card is not on the list", async () => {
    addList("Trade");
    const answer = await changeWishlist(null, [removeChange("Ponder")], context());
    expect(textOf(answer)).toBe("Ponder isn't on Trade.");
    expect(state.writes).toEqual([]);
  });

  it("shows a review for removing a whole row and deletes it on run", async () => {
    const trade = addList("Trade", [{ oracle: 3, quantity: 1 }]);
    const answer = await changeWishlist(null, [removeChange("Ponder")], context());
    const review = block(answer, "review");
    expect(review.title).toBe("Change Trade?");
    expect(review.rows[0]).toMatchObject({ delta: "−1", label: "Ponder", card: { price: "$0.24" } });
    await runReview(answer);
    expect(trade.items).toEqual([]);
    expect(state.writes.some((write) => write.method === "DELETE")).toBe(true);
  });

  it("takes a count off a row when less than its quantity and removes equal or more entirely", async () => {
    const trade = addList("Trade", [{ oracle: 3, quantity: 3 }]);
    const partial = await changeWishlist(null, [removeChange("Ponder", 1)], context());
    expect(block(partial, "review").rows[0]).toMatchObject({ delta: "−1", label: "Ponder" });
    const done = await runReview(partial);
    expect(textOf(done)).toBe("Removed 1 Ponder from Trade. Quantity is now 2.");
    expect(trade.items[0]?.quantity).toBe(2);

    const equal = await changeWishlist(null, [removeChange("Ponder", 2)], context());
    expect(block(equal, "review").rows[0]).toMatchObject({ delta: "−2", label: "Ponder" });
    await runReview(equal);
    expect(trade.items).toEqual([]);

    const other = addList("Other", [{ oracle: 3, quantity: 2 }]);
    const more = await changeWishlist(null, [removeChange("Ponder", 5)], {
      ...context(),
      place: { kind: "wishlist", wishlistId: other.wishlistId },
    });
    expect(block(more, "review").rows[0]).toMatchObject({ delta: "−2", label: "Ponder" });
    await runReview(more);
    expect(other.items).toEqual([]);
  });

  it("lists every printing with set and number and removes them all", async () => {
    const trade = addList("Trade", [
      { oracle: 1, quantity: 1, printingId: printing(101), finish: "nonfoil" },
      { oracle: 1, quantity: 2, printingId: printing(102), finish: "nonfoil" },
    ]);
    trade.labels = {
      [printing(101)]: { setCode: "tst", collectorNumber: "1" },
      [printing(102)]: { setCode: "tst", collectorNumber: "2" },
    };
    const answer = await changeWishlist(null, [removeChange("Opt")], context());
    const review = block(answer, "review");
    expect(review.rows.map((row) => [row.delta, row.label])).toEqual([
      ["−1", "Opt (TST 1)"],
      ["−2", "Opt (TST 2)"],
    ]);
    const done = await runReview(answer);
    expect(textOf(done)).toBe("Removed Opt (TST 1) from Trade. Removed Opt (TST 2) from Trade.");
    expect(trade.items).toEqual([]);
  });

  it("directs a partial remove across printings to the wishlist without writing", async () => {
    const trade = addList("Trade", [
      { oracle: 1, quantity: 1, printingId: printing(101), finish: "nonfoil" },
      { oracle: 1, quantity: 2, printingId: printing(102), finish: "nonfoil" },
    ]);
    for (const count of [1, 2]) {
      const answer = await changeWishlist(null, [removeChange("Opt", count)], context());
      expect(textOf(answer)).toBe("Trade has two printings of Opt. Change them in the wishlist.");
      expect(hasBlock(answer, "review")).toBe(false);
    }
    expect(trade.items.map((item) => item.quantity)).toEqual([1, 2]);
    expect(state.writes).toEqual([]);
  });

  it("reviews removing all printings when the count covers their total and stops when stale", async () => {
    const trade = addList("Trade", [
      { oracle: 1, quantity: 1, printingId: printing(101), finish: "nonfoil" },
      { oracle: 1, quantity: 2, printingId: printing(102), finish: "nonfoil" },
    ]);
    trade.labels = {
      [printing(101)]: { setCode: "tst", collectorNumber: "1" },
      [printing(102)]: { setCode: "tst", collectorNumber: "2" },
    };
    const answer = await changeWishlist(null, [removeChange("Opt", 3)], context());
    expect(state.writes).toEqual([]);
    expect(block(answer, "review").rows.map((row) => row.delta)).toEqual(["−1", "−2"]);
    trade.revision = 5;
    const stale = await runReview(answer);
    expect(textOf(stale)).toBe("The wishlist changed since. Ask again.");
    expect(trade.items.map((item) => item.quantity)).toEqual([1, 2]);
    expect(state.writes).toEqual([]);

    const fresh = await changeWishlist(null, [removeChange("Opt", 3)], context());
    const applied = await runReview(fresh);
    expect(textOf(applied)).toBe("Removed Opt (TST 1) from Trade. Removed Opt (TST 2) from Trade.");
    expect(trade.items).toEqual([]);
  });

  it("asks to change a set on a card that has two printings in the wishlist", async () => {
    addList("Trade", [
      { oracle: 1, quantity: 1, printingId: printing(101), finish: "nonfoil" },
      { oracle: 1, quantity: 2, printingId: printing(102), finish: "nonfoil" },
    ]);
    const answer = await changeWishlist(null, [setChange("Opt", 1)], context());
    expect(textOf(answer)).toBe("Trade has two printings of Opt. Change them in the wishlist.");
    expect(state.writes).toEqual([]);
  });

  it("reports a failed review write with Nothing was changed", async () => {
    const trade = addList("Trade", [{ oracle: 1, quantity: 3 }]);
    const answer = await changeWishlist(null, [setChange("Opt", 1)], context());
    state.failures.push({
      match: (method, path) => method === "PATCH" && path.includes("/items/"),
      status: 500,
      message: "The disk is full.",
    });
    const done = await runReview(answer);
    expect(textOf(done)).toBe("Nothing was changed. The disk is full.");
    expect(trade.items[0]?.quantity).toBe(3);
  });
});

describe("making a wishlist", () => {
  it("trims, NFC-normalises, caps at 100 and links to it", async () => {
    const trimmed = await makeWishlist("  Gifts  ", context());
    expect(textOf(trimmed)).toBe("Made the wishlist Gifts.");
    expect(block(trimmed, "link")).toEqual({
      kind: "link",
      label: "Open wishlist",
      hash: wishlistHash(wishlistId(1)),
    });
    expect(state.writes[0]?.body).toMatchObject({ name: "Gifts" });
    expect(hasBlock(trimmed, "undo")).toBe(false);

    const composed = await makeWishlist("  Cafe\u0301  ", context());
    expect(textOf(composed)).toBe("Made the wishlist Café.");
    expect(state.writes[1]?.body).toMatchObject({ name: "Café" });

    const long = "x".repeat(120);
    await makeWishlist(long, context());
    expect(String(state.writes[2]?.body.name)).toHaveLength(100);
  });

  it("asks what it should be called when the name is empty", async () => {
    const answer = await makeWishlist("   ", context());
    expect(textOf(answer)).toBe("What should it be called?");
    expect(state.writes).toEqual([]);
  });

  it("returns the app error after Nothing was changed when the name is taken", async () => {
    addList("Trade");
    const answer = await makeWishlist("Trade", context());
    expect(textOf(answer)).toBe("Nothing was changed. Another wishlist already uses that name.");
    expect(state.lists).toHaveLength(1);
  });

  it("says it cannot tell after a network error", async () => {
    state.failures.push({
      match: (method, path) => method === "POST" && path === "/api/wishlists",
      network: true,
    });
    const answer = await makeWishlist("Gifts", context());
    expect(textOf(answer)).toBe("I can't tell if that was saved. Check the wishlist.");
    expect(state.lists).toEqual([]);
  });
});

describe("renaming a wishlist", () => {
  it("renames at once with Undo that renames back while the revision is ours", async () => {
    const trade = addList("Trade");
    const answer = await renameWishlist("Trade", "Friday", context());
    expect(textOf(answer)).toBe("Renamed Trade to Friday.");
    expect(trade.name).toBe("Friday");
    expect(state.writes[0]?.body).toMatchObject({ name: "Friday", expectedRevision: 1 });
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("Undone.");
    expect(trade.name).toBe("Trade");
    expect(state.writes[1]?.body).toMatchObject({ name: "Trade", expectedRevision: 2 });
  });

  it("refuses to rename back when the list moved since", async () => {
    const trade = addList("Trade");
    const answer = await renameWishlist("Trade", "Friday", context());
    trade.revision += 1;
    const undone = await runUndo(answer);
    expect(textOf(undone)).toBe("The wishlist changed since, so nothing was undone.");
    expect(trade.name).toBe("Friday");
  });

  it("uses rule 3 when no wishlist name is given", async () => {
    const one = addList("One");
    addList("Two");
    const answer = await renameWishlist(
      null,
      "Friday",
      context({ place: { kind: "wishlist", wishlistId: one.wishlistId } }),
    );
    expect(textOf(answer)).toBe("Renamed One to Friday.");
    expect(one.name).toBe("Friday");

    addList("Three");
    const asked = await renameWishlist(null, "Saturday", context());
    expect(textOf(asked)).toBe("Which wishlist?");
    expect(choicesOf(asked)).toEqual([
      { label: "Friday", intent: { kind: "renameWishlist", from: "Friday", to: "Saturday" } },
      { label: "Two", intent: { kind: "renameWishlist", from: "Two", to: "Saturday" } },
      { label: "Three", intent: { kind: "renameWishlist", from: "Three", to: "Saturday" } },
    ]);
    expect(state.writes).toHaveLength(1);

    state.lists = [];
    const none = await renameWishlist(null, "Friday", context());
    expect(textOf(none)).toBe("You have no wishlist yet.");
    expect(choicesOf(none)).toEqual([
      { label: "Make a wishlist called Wishlist", intent: { kind: "makeWishlist", name: "Wishlist" } },
    ]);
  });

  it("says it's already called that name for the same canonical name", async () => {
    addList("Friday");
    const answer = await renameWishlist("Friday", " friday ", context());
    expect(textOf(answer)).toBe("It's already called Friday.");
    expect(state.writes).toEqual([]);
  });

  it("says when the named wishlist is missing and asks for an empty new name", async () => {
    addList("Trade");
    const missing = await renameWishlist("Nope", "Friday", context());
    expect(textOf(missing)).toBe("I can't find a wishlist called Nope.");
    const empty = await renameWishlist("Trade", "  ", context());
    expect(textOf(empty)).toBe("What should it be called?");
    expect(state.writes).toEqual([]);
  });

  it("returns the app error after Nothing was changed when the new name is taken", async () => {
    addList("Trade");
    addList("Friday");
    const answer = await renameWishlist("Trade", "Friday", context());
    expect(textOf(answer)).toBe("Nothing was changed. Another wishlist already uses that name.");
    expect(state.lists[0]?.name).toBe("Trade");
  });
});

describe("write failures", () => {
  it("says Nothing was changed and offers no Undo after a server error", async () => {
    addList("Trade");
    state.failures.push({
      match: (method, path) => method === "POST" && path.endsWith("/items"),
      status: 500,
      message: "The disk is full.",
    });
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe("Nothing was changed. The disk is full.");
    expect(hasBlock(answer, "undo")).toBe(false);
    expect(state.lists[0]?.items).toEqual([]);
  });

  it("says it cannot tell and offers no Undo after a network error", async () => {
    addList("Trade");
    state.failures.push({
      match: (method, path) => method === "POST" && path.endsWith("/items"),
      network: true,
    });
    const answer = await changeWishlist(null, [addChange("Opt")], context());
    expect(textOf(answer)).toBe("I can't tell if that was saved. Check the wishlist.");
    expect(hasBlock(answer, "undo")).toBe(false);
    expect(hasBlock(answer, "link")).toBe(false);
  });

  it("says it cannot tell when a review write's result is unknown", async () => {
    const trade = addList("Trade", [{ oracle: 1, quantity: 3 }]);
    const answer = await changeWishlist(null, [setChange("Opt", 1)], context());
    state.failures.push({
      match: (method, path) => method === "PATCH" && path.includes("/items/"),
      network: true,
    });
    const done = await runReview(answer);
    expect(textOf(done)).toBe("I can't tell if that was saved. Check the wishlist.");
    expect(trade.items[0]?.quantity).toBe(3);
  });
});
