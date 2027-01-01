// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.js";
import { AddToDeckAction, type AddToDeckCard } from "./add-to-deck.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ readApiJson: vi.fn(), writeApiJson: vi.fn() }));
vi.mock("../api/client.js", async (original) => ({ ...(await original<object>()), ...api }));

const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const stamp = "2026-11-01T00:00:00.000Z";
const card: AddToDeckCard = {
  cardName: "Sol Ring",
  oracleId: id(5, 1),
  printingId: id(9, 1),
  finish: "foil",
};

type Item = {
  itemId: string;
  oracleId: string;
  name: string;
  quantity: number;
  printingId: string | null;
  finish: string | null;
  note: string;
  createdAt: string;
  updatedAt: string;
};
type List = {
  wishlistId: string;
  name: string;
  accentColor: null;
  coverImage: null;
  revision: number;
  createdAt: string;
  updatedAt: null;
  items: Item[];
};
type Write = { path: string; method: string; body: Record<string, unknown> };

function fakeWishlists(names: string[]) {
  const state = {
    lists: names.map(
      (name, index): List => ({
        wishlistId: id(7, index + 1),
        name,
        accentColor: null,
        coverImage: null,
        revision: 1,
        createdAt: stamp,
        updatedAt: null,
        items: [],
      }),
    ),
    writes: [] as Write[],
    postItemFailures: [] as Error[],
    createError: null as Error | null,
    nextItem: 1,
    nextWishlist: names.length + 1,
  };
  const summary = ({ items, ...list }: List) => ({
    ...list,
    entries: items.length,
    copies: items.reduce((total, entry) => total + entry.quantity, 0),
    value: { currency: "USD", amount: null, unknownPrices: items.length },
  });
  const detail = (list: List) => ({ ...summary(list), items: list.items, printingLabels: {}, facts: [], owned: {} });
  const listById = (wishlistId: string) => {
    const list = state.lists.find((other) => other.wishlistId === wishlistId);
    if (!list) throw new ApiError("Wishlist not found.", 404);
    return list;
  };
  api.readApiJson.mockImplementation(async (path: string) => {
    if (path === "/api/wishlists")
      return structuredClone({ wishlists: state.lists.map((list) => ({ ...summary(list), fallbackImage: null })) });
    const match = path.match(/^\/api\/wishlists\/([^/?]+)$/u);
    if (match) return structuredClone(detail(listById(match[1]!)));
    throw new Error(`unexpected read ${path}`);
  });
  api.writeApiJson.mockImplementation(
    async (path: string, { method, body }: { method: string; body: Record<string, unknown> }) => {
      state.writes.push({ path, method, body });
      if (path === "/api/wishlists" && method === "POST") {
        if (state.createError) throw state.createError;
        const name = String(body.name);
        if (state.lists.some((list) => list.name.toLowerCase() === name.toLowerCase()))
          throw new ApiError("Another wishlist already uses that name.", 409);
        const created: List = {
          wishlistId: id(7, state.nextWishlist++),
          name,
          accentColor: null,
          coverImage: null,
          revision: 0,
          createdAt: stamp,
          updatedAt: null,
          items: [],
        };
        state.lists.push(created);
        return structuredClone(detail(created));
      }
      const itemsPath = path.match(/^\/api\/wishlists\/([^/]+)\/items$/u);
      if (itemsPath && method === "POST") {
        const failure = state.postItemFailures.shift();
        if (failure) throw failure;
        const list = listById(itemsPath[1]!);
        if (body.expectedRevision !== list.revision) throw new ApiError("The wishlist changed.", 409);
        const oracleId = String(body.oracleId);
        const printingId = (body.printingId as string | null) ?? null;
        const finish = (body.finish as string | null) ?? null;
        const quantity = Number(body.quantity);
        const existing = list.items.find(
          (item) => item.oracleId === oracleId && item.printingId === printingId && item.finish === finish,
        );
        if (existing) existing.quantity += quantity;
        else
          list.items.push({
            itemId: id(4, state.nextItem++),
            oracleId,
            name: "Sol Ring",
            quantity,
            printingId,
            finish,
            note: "",
            createdAt: stamp,
            updatedAt: stamp,
          });
        list.revision += 1;
        return structuredClone(detail(list));
      }
      const itemPath = path.match(/^\/api\/wishlists\/([^/]+)\/items\/([^/]+)$/u);
      if (itemPath) {
        const list = listById(itemPath[1]!);
        if (body.expectedRevision !== list.revision) throw new ApiError("The wishlist changed.", 409);
        if (method === "PATCH") {
          const target = list.items.find((item) => item.itemId === itemPath[2]);
          if (!target) throw new ApiError("Wishlist item not found.", 404);
          target.quantity = Number(body.quantity);
        } else if (method === "DELETE") {
          list.items = list.items.filter((item) => item.itemId !== itemPath[2]);
        }
        list.revision += 1;
        return structuredClone(detail(list));
      }
      throw new Error(`unexpected write ${method} ${path}`);
    },
  );
  return state;
}

describe("AddToDeckAction wishlist step", () => {
  let container: HTMLDivElement;
  let root: Root;

  const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const panel = () => document.querySelector<HTMLElement>(".add-to-deck-panel");
  const buttons = () => [...(panel()?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
  const button = (text: string) => buttons().find((item) => item.textContent?.trim() === text);
  const click = async (element: Element | null | undefined) => {
    if (!element) throw new Error("missing element");
    await act(async () => (element as HTMLElement).click());
    await settle();
  };
  const run = async (shown: AddToDeckCard = card) => {
    await act(async () => {
      root.render(<AddToDeckAction card={shown} writeToken="token" />);
    });
    await settle();
  };
  const openMenu = async () => {
    const trigger = container.querySelector<HTMLButtonElement>(".add-to-deck-trigger");
    await click(trigger);
  };
  const chooseWishlistEntry = async () => {
    await openMenu();
    const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.startsWith("Add to wishlist"),
    );
    await click(choice);
  };
  const openDirect = async () => {
    const direct = [...container.querySelectorAll<HTMLButtonElement>(".add-to-deck-trigger")].find(
      (item) => item.textContent?.trim() === "Add to wishlist",
    );
    await click(direct);
  };
  const typeName = async (value: string) => {
    const input = panel()?.querySelector<HTMLInputElement>("input");
    if (!input) throw new Error("missing wishlist name input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("adds at once when there is exactly one wishlist, focuses Undo, and sends the shown printing and finish", async () => {
    const store = fakeWishlists(["Wanted"]);
    await run();
    await openDirect();
    await settle();
    expect(panel()?.querySelector(".add-to-deck-panel-heading strong")?.textContent).toBe("Add to wishlist");
    const status = panel()?.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Added to “Wanted”.");
    expect(button("Undo")).toBeDefined();
    expect(document.activeElement).toBe(button("Undo"));
    const posts = store.writes.filter((write) => write.method === "POST" && write.path.endsWith("/items"));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toMatchObject({
      expectedRevision: 1,
      oracleId: card.oracleId,
      quantity: 1,
      printingId: card.printingId,
      finish: "foil",
    });
    expect(store.lists[0]?.items).toHaveLength(1);
  });

  it("wants any printing when the tile stands for the whole card", async () => {
    const store = fakeWishlists(["Wanted"]);
    await run({ ...card, finish: undefined, anyPrinting: true });
    await openDirect();
    await settle();
    expect(store.writes.find((write) => write.path.endsWith("/items"))?.body).toMatchObject({
      oracleId: card.oracleId,
      printingId: null,
      finish: null,
    });
  });

  it("does not add again when the write token changes while the panel is open", async () => {
    const store = fakeWishlists(["Wanted"]);
    await run();
    await openDirect();
    await settle();
    await act(async () => root.render(<AddToDeckAction card={{ ...card }} writeToken="next-token" />));
    await settle();
    expect(store.writes).toHaveLength(1);
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “Wanted”.");
  });

  it("asks which wishlist when there are two, with New wishlist last", async () => {
    const store = fakeWishlists(["One", "Two"]);
    await run();
    await chooseWishlistEntry();
    expect(panel()?.querySelector(".add-to-deck-panel-heading strong")?.textContent).toBe("Add to wishlist");
    const options = [...(panel()?.querySelectorAll<HTMLButtonElement>(".add-to-deck-options button") ?? [])].map(
      (item) => item.textContent,
    );
    expect(options).toEqual(["One", "Two", "New wishlist"]);
    expect(store.writes).toHaveLength(0);
    await click(button("Two"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “Two”.");
    expect(store.writes[0]?.path).toBe(`/api/wishlists/${id(7, 2)}/items`);
  });

  it("asks for a name when there is no wishlist, creates it, and adds the card", async () => {
    const store = fakeWishlists([]);
    await run();
    await chooseWishlistEntry();
    const input = panel()?.querySelector<HTMLInputElement>('input[maxlength="100"]');
    expect(input).not.toBeNull();
    expect(panel()?.textContent).toContain("Wishlist name");
    await typeName("Modern");
    await click(button("Create and add"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “Modern”.");
    expect(store.writes.map((write) => [write.method, write.path])).toEqual([
      ["POST", "/api/wishlists"],
      ["POST", `/api/wishlists/${id(7, 1)}/items`],
    ]);
    expect(store.writes[0]?.body).toMatchObject({ name: "Modern" });
    expect(store.lists[0]?.items).toHaveLength(1);
  });

  it("shows the server's taken-name message and keeps the name form open", async () => {
    const store = fakeWishlists(["Taken", "Other"]);
    await run();
    await chooseWishlistEntry();
    await click(button("New wishlist"));
    await typeName("Taken");
    await click(button("Create and add"));
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toBe("Another wishlist already uses that name.");
    expect(panel()?.querySelector("input")).not.toBeNull();
    expect(store.writes).toHaveLength(1);
    expect(store.lists).toHaveLength(2);
  });

  it("a second add shows the new quantity and Undo sends the old quantity", async () => {
    const store = fakeWishlists(["Wanted"]);
    await run();
    await openDirect();
    await settle();
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await settle();
    await openDirect();
    await settle();
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe(
      "“Sol Ring” is already on “Wanted”. Quantity is now 2.",
    );
    expect(document.activeElement).toBe(button("Undo"));
    await click(button("Undo"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Undone.");
    const patch = store.writes.find((write) => write.method === "PATCH");
    expect(patch?.path).toBe(`/api/wishlists/${id(7, 1)}/items/${id(4, 1)}`);
    expect(patch?.body).toMatchObject({ expectedRevision: 3, quantity: 1 });
    expect(store.lists[0]?.items[0]?.quantity).toBe(1);
  });

  it("Undo of a new entry deletes it", async () => {
    const store = fakeWishlists(["Wanted"]);
    await run();
    await openDirect();
    await settle();
    await click(button("Undo"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Undone.");
    const removed = store.writes.find((write) => write.method === "DELETE");
    expect(removed?.path).toBe(`/api/wishlists/${id(7, 1)}/items/${id(4, 1)}`);
    expect(removed?.body).toMatchObject({ expectedRevision: 2 });
    expect(store.lists[0]?.items).toEqual([]);
  });

  it("says nothing was undone when the wishlist changed since the add", async () => {
    const store = fakeWishlists(["Wanted"]);
    await run();
    await openDirect();
    await settle();
    store.lists[0]!.revision = 9;
    await click(button("Undo"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe(
      "The wishlist changed since, so nothing was undone.",
    );
    expect(store.lists[0]?.items).toHaveLength(1);
    expect(store.lists[0]?.revision).toBe(9);
  });

  it("reads the list again and sends once more after a 409", async () => {
    const store = fakeWishlists(["Wanted"]);
    store.postItemFailures.push(new ApiError("The card data changed. Try again.", 409));
    await run();
    await openDirect();
    await settle();
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “Wanted”.");
    const posts = store.writes.filter((write) => write.method === "POST" && write.path.endsWith("/items"));
    expect(posts).toHaveLength(2);
    expect(
      (api.readApiJson as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([path]) => path === `/api/wishlists/${id(7, 1)}`,
      ),
    ).toHaveLength(2);
  });

  it("keeps the panel open with Try again after a failed add", async () => {
    const store = fakeWishlists(["Wanted"]);
    store.postItemFailures.push(new ApiError("The disk is full.", 500));
    await run();
    await openDirect();
    await settle();
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toBe("The card was not added. The disk is full.");
    expect(button("Try again")).toBeDefined();
    await click(button("Try again"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “Wanted”.");
    expect(store.writes.filter((write) => write.method === "POST" && write.path.endsWith("/items"))).toHaveLength(2);
  });

  it("keeps a newly created wishlist selected when its add fails and does not create it again on retry", async () => {
    const store = fakeWishlists([]);
    store.postItemFailures.push(new ApiError("The disk is full.", 500));
    await run();
    await chooseWishlistEntry();
    await typeName("Fresh");
    await click(button("Create and add"));
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toBe("The card was not added. The disk is full.");
    await click(button("Try again"));
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “Fresh”.");
    expect(store.writes.filter((write) => write.path === "/api/wishlists")).toHaveLength(1);
    expect(store.lists).toHaveLength(1);
    expect(store.lists[0]?.items).toHaveLength(1);
  });

  it("a double click sends one request", async () => {
    const store = fakeWishlists(["One", "Two"]);
    await run();
    await chooseWishlistEntry();
    const choice = button("One");
    if (!choice) throw new Error("missing wishlist choice");
    await act(async () => {
      choice.click();
      choice.click();
    });
    await settle();
    expect(panel()?.querySelector('[role="status"]')?.textContent).toBe("Added to “One”.");
    const posts = store.writes.filter((write) => write.method === "POST" && write.path.endsWith("/items"));
    expect(posts).toHaveLength(1);
    expect(store.lists[0]?.items).toHaveLength(1);
    expect(store.lists[0]?.items[0]?.quantity).toBe(1);
  });
});

describe("AddToDeckAction existing deck step", () => {
  let container: HTMLDivElement;
  let root: Root;

  const settle = async () => {
    for (let tick = 0; tick < 3; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  const panel = () => document.querySelector<HTMLElement>(".add-to-deck-panel");
  const buttons = () => [...(panel()?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
  const button = (text: string) => buttons().find((item) => item.textContent?.trim() === text);
  const click = async (element: Element | null | undefined) => {
    if (!element) throw new Error("missing element");
    await act(async () => (element as HTMLElement).click());
    await settle();
  };
  const openExisting = async () => {
    await act(async () => {
      root.render(<AddToDeckAction card={card} writeToken="token" />);
    });
    await settle();
    await click(container.querySelector<HTMLButtonElement>(".add-to-deck-trigger"));
    const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.startsWith("Add to existing deck"),
    );
    await click(choice);
  };
  const summary = {
    deckId: id(1, 1),
    createdAt: stamp,
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId: id(2, 1),
    revision: 1,
    title: "Existing Deck",
    entryCount: 0,
    commanderColors: [],
    commanderColorState: "none",
    artwork: null,
    registered: false,
  };

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("offers a new deck in place of the form when the list is empty and focuses its name field", async () => {
    api.readApiJson.mockResolvedValue({ decks: [] });
    await openExisting();
    expect(panel()?.textContent).toContain("No decks yet.");
    expect(button("Add card")).toBeUndefined();
    expect(panel()?.querySelector("select")).toBeNull();
    const create = button("Create a new deck");
    expect(create).toBeDefined();
    expect(document.activeElement).toBe(create);
    await click(create);
    expect(panel()?.getAttribute("aria-label")).toContain(card.cardName);
    const name = panel()?.querySelector<HTMLInputElement>("input");
    expect(name).not.toBeNull();
    expect(document.activeElement).toBe(name);
    expect(panel()?.querySelector("label")?.textContent).toContain("Deck name");
    expect(button("Create and add")).toBeDefined();
  });

  it("keeps the existing deck form when the list has a deck", async () => {
    api.readApiJson.mockResolvedValue({ decks: [summary] });
    await openExisting();
    expect(panel()?.textContent).not.toContain("No decks yet.");
    expect(panel()?.querySelector("select")).not.toBeNull();
    expect(button("Create a new deck")).toBeUndefined();
    expect(button("Add card")).toBeDefined();
  });

  it("keeps the error form when the list fails", async () => {
    api.readApiJson.mockRejectedValue(new Error("Deck directory unavailable"));
    await openExisting();
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toBe("Deck directory unavailable");
    expect(button("Create a new deck")).toBeUndefined();
    expect(panel()?.textContent).not.toContain("No decks yet.");
    expect(button("Add card")).toBeDefined();
  });
});

describe("AddToDeckAction binder button", () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = async (props: {
    shown?: AddToDeckCard;
    refusal?: string;
    onAddToBinder?: () => void;
    compact?: boolean;
    menuOnly?: boolean;
  }) => {
    await act(async () =>
      root.render(
        <AddToDeckAction
          card={props.shown ?? card}
          writeToken="token"
          refusal={props.refusal}
          onAddToBinder={props.onAddToBinder}
          compact={props.compact}
          menuOnly={props.menuOnly}
        />,
      ),
    );
  };
  const triggers = () => [...container.querySelectorAll<HTMLButtonElement>(".add-to-deck-trigger")];
  const label = (item: HTMLButtonElement) => item.textContent?.trim();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("puts Add to binder between the other two buttons and calls back", async () => {
    const onAddToBinder = vi.fn();
    await render({ onAddToBinder });
    expect(triggers().map(label)).toEqual(["Add to deck", "Add to binder", "Add to wishlist"]);
    const binder = triggers()[1]!;
    expect(binder.className).toBe("add-to-deck-trigger");
    expect(binder.disabled).toBe(false);
    await act(async () => binder.click());
    expect(onAddToBinder).toHaveBeenCalledTimes(1);
  });

  it("stays hidden without the prop, when compact, or in a menu", async () => {
    await render({});
    expect(triggers().map(label)).toEqual(["Add to deck", "Add to wishlist"]);
    await render({ onAddToBinder: () => {}, compact: true });
    expect(triggers()).toHaveLength(1);
    await render({ onAddToBinder: () => {}, menuOnly: true });
    expect(triggers()).toHaveLength(0);
  });

  it("is disabled for the same refusal, and without an exact printing and finish", async () => {
    await render({ onAddToBinder: () => {}, refusal: "Arena only" });
    expect(triggers().map((item) => item.disabled)).toEqual([true, true, true]);
    await render({ onAddToBinder: () => {}, shown: { ...card, printingId: undefined } });
    expect(label(triggers()[1]!)).toBe("Add to binder");
    expect(triggers()[1]!.disabled).toBe(true);
    await render({ onAddToBinder: () => {}, shown: { ...card, finish: null } });
    expect(triggers()[1]!.disabled).toBe(true);
  });
});
