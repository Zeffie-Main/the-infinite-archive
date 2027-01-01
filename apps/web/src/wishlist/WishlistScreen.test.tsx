// @vitest-environment happy-dom
import type { WishlistItem } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WishlistScreen } from "./WishlistScreen.js";
import { collectionPublicationChangedEvent } from "../collection/collection-publication-signal.js";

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
    readApiText: vi.fn(),
    writeApiJson: vi.fn(),
    parseWire: vi.fn((_schema: unknown, value: unknown) => value),
    ApiError,
  };
});
vi.mock("../api/client.js", async (original) => ({ ...(await original<object>()), ...api }));

const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const listId = id(7);
const alpha = id(6, 1);
const bravo = id(6, 2);

const item = (n: number, name: string, extra: Partial<WishlistItem> = {}) =>
  ({
    itemId: id(6, n),
    oracleId: id(5, n),
    name,
    quantity: 1,
    printingId: null,
    finish: null,
    note: "",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...extra,
  }) as WishlistItem;

type List = {
  wishlistId: string;
  name: string;
  accentColor: string | null;
  coverImage?: string;
  fallbackImage?: string;
  revision: number;
  items: WishlistItem[];
};
type Write = { path: string; method: string; body: Record<string, unknown> };

/** A store that checks revision and review as the API does. `hold` keeps the matching answers back until released. */
function fakeStore(lists: List[]) {
  const state = {
    lists,
    review: 1,
    writes: [] as Write[],
    refuse: null as string | null,
    binders: [
      {
        collectionId: id(3, 1),
        displayName: "Binder One",
        kind: "manual",
        accentColor: null as string | null,
        coverImage: null as string | null,
        activeSnapshotId: "head-1",
        totalLots: 0,
        totalQuantity: 0,
        currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
      },
    ],
  };
  let held: { match: (path: string, write?: Write) => boolean; open: Promise<void> } | null = null;
  const answer = async <T,>(value: T, path: string, write?: Write): Promise<T> => {
    // The answer is what the store held when it was asked, even when it arrives late.
    const kept = structuredClone(value);
    if (held?.match(path, write)) await held.open;
    return kept;
  };
  const summary = ({ items, ...list }: List) => ({
    coverImage: null,
    fallbackImage: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: null,
    ...list,
    entries: items.length,
    copies: items.reduce((sum, entry) => sum + entry.quantity, 0),
    value: { currency: "USD", amount: null, unknownPrices: items.length },
  });
  const detail = (list: List) => ({
    ...summary(list),
    items: list.items,
    printingLabels: {},
    facts: [],
    owned: { [id(5, 1)]: 3 },
    catalogReview: { version: state.review },
  });
  api.readApiJson.mockImplementation(async (path: string) => {
    if (path === "/api/wishlists")
      return answer({ wishlists: state.lists.map(summary), catalogReview: { version: state.review } }, path);
    if (path.startsWith("/api/cards/search"))
      return {
        matches: [{ oracleId: id(5, 9), canonicalName: "Sol Ring", matchedName: "Sol Ring", matchKind: "primary" }],
      };
    if (path.startsWith("/api/cards/printing-picker"))
      return {
        state: "resolved",
        variants: [
          {
            printingId: id(4, 7),
            canonicalName: "Alpha",
            setCode: "TST",
            setName: "Test Set",
            collectorNumber: "7",
            language: "en",
            finish: "nonfoil",
            eligible: true,
            images: [],
          },
          {
            printingId: id(4, 7),
            canonicalName: "Alpha",
            setCode: "TST",
            setName: "Test Set",
            collectorNumber: "7",
            language: "en",
            finish: "foil",
            eligible: true,
            images: [],
          },
        ],
      };
    if (path === "/api/collection/named/collections")
      return answer({ state: "available", collections: state.binders }, path);
    if (path.includes("/printings")) return { printings: [], options: [] };
    const list = state.lists.find((other) => path === `/api/wishlists/${other.wishlistId}`);
    if (!list) throw new api.ApiError("That wishlist does not exist.", 404);
    return answer(detail(list), path);
  });
  api.writeApiJson.mockImplementation(
    async (path: string, { method, body }: { method: string; body: Record<string, unknown> }) => {
      const write = { path, method, body };
      state.writes.push(write);
      await answer(null, path, write);
      if (state.refuse) throw new api.ApiError(state.refuse, 400);
      if (
        (body.expectedCatalogReview as { version: number } | undefined)?.version !== state.review &&
        path !== "/api/collection/named/collections"
      )
        throw new api.ApiError("The card data changed. Try again.", 409);
      if (path === "/api/collection/named/collections") {
        const created = {
          collectionId: id(3, state.binders.length + 1),
          displayName: body.displayName as string,
          kind: "manual",
          accentColor: body.accentColor as string | null,
          coverImage: body.coverImage as string | null,
          activeSnapshotId: `head-${state.binders.length + 1}`,
          totalLots: 0,
          totalQuantity: 0,
          currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
        };
        state.binders = [...state.binders, created];
        return {
          collectionId: created.collectionId,
          displayName: created.displayName,
          accentColor: created.accentColor,
          coverImage: created.coverImage,
        };
      }
      if (path === "/api/wishlists") {
        const list = {
          wishlistId: id(7, state.lists.length + 1),
          name: body.name as string,
          accentColor: body.accentColor as string,
          revision: 0,
          items: [],
        };
        state.lists = [...state.lists, list];
        return detail(list);
      }
      const list = state.lists.find((other) => path.startsWith(`/api/wishlists/${other.wishlistId}`));
      if (!list) throw new api.ApiError("That wishlist does not exist.", 404);
      if (body.expectedRevision !== list.revision) throw new api.ApiError("The wishlist changed.", 409);
      const { expectedRevision: _revision, expectedCatalogReview: _review, ...edit } = body;
      const got = path.match(/\/items\/([^/]+)\/got$/u);
      if (got) {
        const target = list.items.find((entry) => entry.itemId === got[1]);
        if (!target) throw new api.ApiError("Wishlist item not found.", 404);
        const quantity = Number(edit.quantity);
        if (quantity > target.quantity)
          throw new api.ApiError(`This wishlist only wants ${target.quantity} of that card.`, 400);
        list.revision += 1;
        list.items =
          target.quantity === quantity
            ? list.items.filter((entry) => entry.itemId !== target.itemId)
            : list.items.map((entry) =>
                entry.itemId === target.itemId ? { ...entry, quantity: entry.quantity - quantity } : entry,
              );
        return structuredClone(detail(list));
      }
      const itemId = path.split("/items/")[1];
      list.revision += 1;
      if (method === "POST") list.items = [...list.items, item(9, "Sol Ring", edit)];
      else if (itemId && method === "DELETE") list.items = list.items.filter((entry) => entry.itemId !== itemId);
      else if (itemId)
        list.items = list.items.map((entry) => (entry.itemId === itemId ? { ...entry, ...edit } : entry));
      else if (method === "DELETE") {
        state.lists = state.lists.filter((other) => other !== list);
        return undefined;
      } else Object.assign(list, edit);
      return structuredClone(detail(list));
    },
  );
  return Object.assign(state, {
    hold(match: (path: string, write?: Write) => boolean) {
      const gate = Promise.withResolvers<void>();
      held = { match, open: gate.promise };
      return () => {
        held = null;
        gate.resolve();
      };
    },
    noteOf: (itemId: string) =>
      state.lists.flatMap((list) => list.items).find((entry) => entry.itemId === itemId)?.note,
  });
}

const wants = (...items: WishlistItem[]): List => ({
  wishlistId: listId,
  name: "Trade night",
  accentColor: null,
  revision: 1,
  items,
});

describe("wishlist screen", () => {
  let container: HTMLDivElement;
  let root: Root;
  let route: string | undefined;
  const onOpenCard = vi.fn();

  const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const render = async (wishlistId?: string, active = true) => {
    route = wishlistId;
    await act(async () =>
      root.render(<WishlistScreen writeToken="t" active={active} wishlistId={wishlistId} onOpenCard={onOpenCard} />),
    );
    await settle();
  };
  /** The app's router: the screen gets its list from the address. */
  const follow = async () => {
    await settle();
    await render(window.location.hash.split("/")[1]);
  };
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button, [role="menuitem"]')].find(
      (element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === name,
    );
  const click = async (name: string) => {
    const target = button(name);
    if (!target) throw new Error(`No button “${name}”`);
    await act(async () => target.click());
    await settle();
  };
  const note = (name: string) =>
    [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].find(
      (area) => area.getAttribute("aria-label") === `Note for ${name}`,
    )!;
  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const blur = (field: HTMLElement) =>
    act(async () => void field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  const alerts = () => [...document.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent).join("\n");

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    window.location.hash = "";
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    window.localStorage.clear();
    delete (window as { archiveShell?: unknown }).archiveShell;
  });

  describe("saving", () => {
    it("never shows a late read over a newer saved note", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { note: "old" }))]);
      await render(listId);
      // The user leaves and comes back, and that second read answers last.
      const release = store.hold((path, write) => !write && path.endsWith(listId));
      await render(listId, false);
      await render(listId);
      await type(note("Alpha"), "new");
      await blur(note("Alpha"));
      await settle();
      expect(store.noteOf(alpha)).toBe("new");
      release();
      await settle();
      expect(note("Alpha").value).toBe("new");
    });

    it("saves notes edited on two cards at once", async () => {
      const store = fakeStore([wants(item(1, "Alpha"), item(2, "Bravo"))]);
      await render(listId);
      const release = store.hold((_path, write) => write?.path.endsWith(alpha) ?? false);
      await type(note("Alpha"), "first");
      await blur(note("Alpha"));
      await type(note("Bravo"), "second");
      await blur(note("Bravo"));
      await settle();
      release();
      await settle();
      await settle();
      expect([store.noteOf(alpha), store.noteOf(bravo)]).toEqual(["first", "second"]);
      expect(store.writes.map(({ body }) => body.expectedRevision)).toEqual([1, 2]);
      expect(alerts()).toBe("");
    });

    it("keeps a failed note marked with its text after another card saves, until it is saved", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { note: "old" }), item(2, "Bravo"))]);
      await render(listId);
      store.refuse = "The disk is full.";
      await type(note("Alpha"), "typed");
      await blur(note("Alpha"));
      await settle();
      store.refuse = null;
      await type(note("Bravo"), "fine");
      await blur(note("Bravo"));
      await settle();
      expect(store.noteOf(bravo)).toBe("fine");
      expect(note("Alpha").value).toBe("typed");
      expect(note("Alpha").getAttribute("aria-invalid")).toBe("true");
      expect(alerts()).toContain("The note on “Alpha” is not saved. The disk is full.");

      await click("Try again");
      expect(store.noteOf(alpha)).toBe("typed");
      expect(note("Alpha").getAttribute("aria-invalid")).toBeNull();
      expect(alerts()).toBe("");
    });

    it("drops a failed note only when asked", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { note: "old" }))]);
      await render(listId);
      store.refuse = "The disk is full.";
      await type(note("Alpha"), "typed");
      await blur(note("Alpha"));
      await settle();
      await click("Discard note");
      expect(note("Alpha").value).toBe("old");
    });

    it("shows another window's list after a conflict and keeps the typed note", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { note: "old" }))]);
      await render(listId);
      store.lists[0]!.items = [item(1, "Alpha", { note: "theirs", quantity: 4 }), item(2, "Bravo")];
      store.lists[0]!.revision = 5;
      await type(note("Alpha"), "mine");
      await blur(note("Alpha"));
      await settle();
      expect(alerts()).toContain("changed in another window");
      expect(note("Bravo")).toBeTruthy();
      expect(note("Alpha").value).toBe("mine");
      expect(store.noteOf(alpha)).toBe("theirs");
      await click("Try again");
      expect(store.noteOf(alpha)).toBe("mine");
    });

    it("sends a change again when only something outside the list moved", async () => {
      const store = fakeStore([wants(item(1, "Alpha"))]);
      await render(listId);
      store.review = 2;
      await type(note("Alpha"), "mine");
      await blur(note("Alpha"));
      await settle();
      expect(store.noteOf(alpha)).toBe("mine");
      expect(alerts()).toBe("");
    });

    it("saves a typed note on leaving, and says so on the boxes when that fails", async () => {
      const store = fakeStore([wants(item(1, "Alpha"))]);
      await render(listId);
      store.refuse = "The disk is full.";
      await type(note("Alpha"), "typed");
      await render();
      expect(store.writes).toHaveLength(1);
      expect(alerts()).toContain("A note in “Trade night” is not saved.");
      store.refuse = null;
      await click("Open wishlist");
      await follow();
      expect(note("Alpha").value).toBe("typed");
    });

    it("holds the browser tab and the desktop window while a note is unsaved", async () => {
      let decide: (() => Promise<unknown>) | undefined;
      (window as { archiveShell?: unknown }).archiveShell = {
        onCloseRequest: (next: () => Promise<unknown>) => {
          decide = next;
          return () => undefined;
        },
      };
      const store = fakeStore([wants(item(1, "Alpha"))]);
      await render(listId);
      const leave = () => {
        const event = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };
      expect(leave()).toBe(false);
      store.refuse = "The disk is full.";
      await type(note("Alpha"), "typed");
      let answer: unknown;
      await act(async () => {
        answer = await decide!();
      });
      expect(answer).toBe("unsaved");
      await act(async () => expect(leave()).toBe(true));
      store.refuse = null;
      await act(async () => {
        answer = await decide!();
      });
      expect(answer).toBe(true);
      expect(store.noteOf(alpha)).toBe("typed");
    });
  });

  describe("open wishlist", () => {
    it("returns focus to the search after adding a card", async () => {
      const store = fakeStore([wants()]);
      await render(listId);
      expect(container.textContent).toContain("No cards yet");
      const input = container.querySelector<HTMLInputElement>("#wishlist-card-search")!;
      vi.useFakeTimers();
      await type(input, "Sol");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      vi.useRealTimers();
      const match = [...container.querySelectorAll<HTMLButtonElement>(".deck-construction-controls button")].find(
        (element) => element.textContent?.includes("Sol Ring"),
      );
      await act(async () => match!.click());
      await settle();
      expect(store.lists[0]!.items.map(({ name }) => name)).toEqual(["Sol Ring"]);
      expect(document.activeElement).toBe(input);
    });

    it("moves focus to the next card on remove, then to the search when the list empties", async () => {
      fakeStore([wants(item(1, "Alpha"), item(2, "Bravo"))]);
      await render(listId);
      button("Remove Alpha")!.focus();
      await click("Remove Alpha");
      expect((document.activeElement as HTMLElement).dataset.entryId).toBe(bravo);
      button("Remove Bravo")!.focus();
      await click("Remove Bravo");
      expect(document.activeElement).toBe(container.querySelector("#wishlist-card-search"));
    });

    it("asks before removing only when the card has a note", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { note: "for Ana" }), item(2, "Bravo"))]);
      await render(listId);
      await click("Remove Bravo");
      expect(store.lists[0]!.items).toHaveLength(1);
      await click("Remove Alpha");
      expect(store.lists[0]!.items).toHaveLength(1);
      expect(document.querySelector("dialog")?.textContent).toContain("for Ana");
      await click("Cancel");
      expect(store.lists[0]!.items).toHaveLength(1);
      await click("Remove Alpha");
      await click("Remove");
      expect(store.lists[0]!.items).toHaveLength(0);
    });

    it("adds up quick quantity clicks", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { quantity: 2 }))]);
      await render(listId);
      const more = [...container.querySelectorAll<HTMLButtonElement>("button")].find((element) =>
        /^(Increase|Add one).*Alpha/u.test(element.getAttribute("aria-label") ?? ""),
      )!;
      await act(async () => {
        more.click();
        more.click();
      });
      await settle();
      expect(store.lists[0]!.items[0]!.quantity).toBe(4);
    });

    it("shows totals, owned copies and the reason of a refused change", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { quantity: 5 }), item(2, "Bravo"))]);
      await render(listId);
      const totals = container.querySelector('[aria-label="Wishlist totals"]')!.textContent;
      expect(totals).toContain("6 cards");
      expect(totals).toContain("Prices unknown");
      expect(totals).toContain("3 already owned");
      expect(container.querySelector(".wishlist-owned")?.textContent).toBe("You own 3");
      store.refuse = "This wishlist already has that card.";
      await click("Remove Bravo");
      expect(alerts()).toContain("already has that card");
    });

    it("clears an exact printing back to any printing", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { printingId: id(4), finish: "foil" }))]);
      await render(listId);
      await click("Change printing of Alpha: A specific printing · foil");
      await click("Any printing");
      expect(store.writes.at(-1)?.body).toMatchObject({ printingId: null, finish: null, expectedRevision: 1 });
    });

    it("starts with full cards and their wanted counts, and remembers its view apart from the decks", async () => {
      window.localStorage.setItem("mtg-tool.deck-card-view.v1", "stacks");
      fakeStore([wants(item(1, "Alpha", { quantity: 3 }), item(2, "Bravo"))]);
      await render(listId);
      expect(button("Columns")?.getAttribute("aria-pressed")).toBe("true");
      expect([...container.querySelectorAll(".card-stack-quantity")].map((badge) => badge.textContent)).toEqual(["3"]);
      await click("List");
      expect(container.querySelector(".card-stack-quantity")).toBeNull();
      expect(window.localStorage.getItem("mtg-tool.deck-card-view.v1")).toBe("stacks");
      await render();
      await render(listId);
      expect(button("List")?.getAttribute("aria-pressed")).toBe("true");
    });

    it("opens a card's details with the cards the list shows, in the order it shows them", async () => {
      fakeStore([wants(item(2, "Bravo"), item(3, "Charlie"), item(1, "Alpha", { quantity: 2 }))]);
      await render(listId);
      await type(document.querySelector<HTMLInputElement>('input[placeholder="Search cards"]')!, "a");
      const names = () => onOpenCard.mock.lastCall?.[1].map(({ name }: { name: string }) => name);
      const open = (itemId: string) =>
        act(async () =>
          container.querySelector<HTMLElement>(`[data-entry-id="${itemId}"] button.deck-entry-thumbnail`)!.click(),
        );
      await open(bravo);
      expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
      expect(onOpenCard.mock.lastCall?.[2]).toBe(1);
      expect(onOpenCard.mock.lastCall?.[1].every(({ editable }: { editable: boolean }) => !editable)).toBe(true);
      await type(document.querySelector<HTMLInputElement>('input[placeholder="Search cards"]')!, "b");
      await open(bravo);
      expect(names()).toEqual(["Bravo"]);
    });

    it("says plainly that a wishlist is gone", async () => {
      fakeStore([]);
      await render(listId);
      expect(container.textContent).toContain("This wishlist does not exist any more");
      await click("See all wishlists");
      expect(window.location.hash).toBe("#wishlist");
    });
  });

  describe("boxes", () => {
    it("offers to create a wishlist when there is none, then opens it", async () => {
      const store = fakeStore([]);
      await render();
      expect(container.textContent).toContain("No wishlists yet");
      store.review = 2; // A deck save in between must not get in the way.
      await click("New wishlist");
      await type(document.querySelector<HTMLInputElement>("dialog input")!, "Modern staples");
      await act(async () => document.querySelector<HTMLFormElement>("dialog form")?.requestSubmit());
      if (!store.lists.length) await click("Create");
      expect(store.writes.at(-1)?.body).toMatchObject({
        name: "Modern staples",
        accentColor: "#9E9E9E",
        coverImage: null,
      });
      expect(window.location.hash).toBe(`#wishlist/${id(7, 1)}`);
      await follow();
      expect(container.querySelector("h1")?.textContent).toBe("Modern staples");
    });

    it("shows cards and never a made-up price, and comes back to the box it opened", async () => {
      fakeStore([wants(item(1, "Alpha")), { ...wants(), wishlistId: id(7, 2), name: "Empty" }]);
      await render();
      const boxes = [...container.querySelectorAll<HTMLElement>("[data-wishlist-id]")];
      expect(boxes[0]!.textContent).toContain("1 card · Price unknown");
      expect(boxes[1]!.textContent).toContain("0 cards · $0.00");
      await act(async () => boxes[1]!.click());
      await follow();
      await click("Back to wishlists");
      await follow();
      expect(route).toBeUndefined();
      expect((document.activeElement as HTMLElement).dataset.wishlistId).toBe(id(7, 2));
    });

    it("shows a card's art until a cover is chosen, and keeps it out of the edit dialog", async () => {
      const cover = (n: number) => `/api/images/printings/${id(4, n)}/normal?face=-1`;
      fakeStore([
        { ...wants(item(1, "Alpha")), fallbackImage: cover(1) },
        { ...wants(), wishlistId: id(7, 2), name: "Chosen", coverImage: cover(2) },
        { ...wants(), wishlistId: id(7, 3), name: "Empty" },
      ]);
      await render();
      const boxes = [...container.querySelectorAll("[data-wishlist-id]")];
      expect(boxes.map((box) => box.querySelector("img")?.getAttribute("src"))).toEqual([
        cover(1),
        cover(2),
        undefined,
      ]);
      await act(
        async () => void boxes[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
      );
      await click("Edit");
      expect(document.querySelector("dialog")?.innerHTML).not.toContain(cover(1));
    });

    it("disables both exports for an empty wishlist and enables them when it has cards", async () => {
      fakeStore([{ ...wants(), wishlistId: id(7, 2), name: "Empty" }, wants(item(1, "Alpha"))]);
      await render();
      const openMenu = async (name: string) => {
        const box = [...container.querySelectorAll<HTMLElement>("[data-wishlist-id]")].find((element) =>
          element.textContent?.includes(name),
        )!;
        await act(
          async () => void box.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
        );
      };
      const exportItem = (name: string) =>
        [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
          (element) => element.textContent === name,
        )!;

      await openMenu("Empty");
      expect(exportItem("Export text").getAttribute("aria-disabled")).toBe("true");
      expect(exportItem("Export CSV").getAttribute("aria-disabled")).toBe("true");
      await click("Export CSV");
      expect(api.readApiText).not.toHaveBeenCalled();
      await act(
        async () =>
          void document
            .querySelector('[role="menu"]')!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );

      await openMenu("Trade night");
      expect(exportItem("Export text").getAttribute("aria-disabled")).toBeNull();
      expect(exportItem("Export CSV").getAttribute("aria-disabled")).toBeNull();
    });

    it("deletes after one plain question that names the wishlist", async () => {
      const other = (n: number, name: string) => ({ ...wants(), wishlistId: id(7, n), name });
      const store = fakeStore([other(3, "First"), wants(item(1, "Alpha")), other(2, "Keep")]);
      await render();
      const box = container.querySelector<HTMLElement>(`[data-wishlist-id="${listId}"]`)!;
      await act(async () => void box.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      await click("Delete");
      expect(document.querySelector("dialog")?.textContent).toContain("Delete “Trade night”?");
      await click("Delete wishlist");
      expect(store.lists.map(({ name }) => name)).toEqual(["First", "Keep"]);
      expect(container.textContent).not.toContain("Trade night");
      expect((document.activeElement as HTMLElement).dataset.wishlistId).toBe(id(7, 2));
    });
  });

  describe("got it", () => {
    const dialog = () => document.querySelector("dialog");
    const chooseBinder = async () => {
      await act(async () => dialog()!.querySelector<HTMLElement>('[role="radio"]')!.click());
      await settle();
    };

    it("sends an exact entry straight to the binder choice", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { quantity: 2, printingId: id(4, 1), finish: "nonfoil" }))]);
      await render(listId);
      await click("Got it: Alpha");
      expect(document.querySelector('[aria-label="Which printing did you get?"]')).toBeNull();
      expect(dialog()!.querySelector("h2")?.textContent).toBe("Got Alpha");
      expect(button("Add to binder")!.disabled).toBe(true);
      await chooseBinder();
      expect(button("Add to binder")!.disabled).toBe(false);
      await click("Add to binder");
      expect(store.writes.at(-1)).toMatchObject({
        path: `/api/wishlists/${listId}/items/${id(6, 1)}/got`,
        method: "POST",
        body: {
          quantity: 1,
          printingId: id(4, 1),
          finish: "nonfoil",
          binder: { collectionId: id(3, 1), expectedActiveSnapshotId: "head-1" },
        },
      });
      expect(dialog()).toBeNull();
      expect(store.lists[0]!.items[0]!.quantity).toBe(1);
      expect(alerts()).toContain("Added 1 Alpha to Binder One.");
      expect(document.activeElement).toBe(button("Got it: Alpha"));
    });

    it("asks which printing for an any entry and sends the chosen one", async () => {
      const store = fakeStore([wants(item(1, "Alpha"))]);
      await render(listId);
      await click("Got it: Alpha");
      const picker = () => document.querySelector<HTMLElement>('[aria-label="Which printing did you get?"]');
      expect(picker()).not.toBeNull();
      expect(dialog()).toBeNull();
      await settle();
      await settle();
      const choose = picker()!.querySelector<HTMLButtonElement>(
        `[data-printing-id="${id(4, 7)}"] button.deck-printing-choose`,
      )!;
      expect(choose.getAttribute("aria-label")).toContain("Regular");
      await act(async () => choose.click());
      await settle();
      expect(picker()).toBeNull();
      expect(dialog()!.querySelector("h2")?.textContent).toBe("Got Alpha");
      expect(dialog()!.textContent).toContain("TST 7 · nonfoil");
      await chooseBinder();
      await click("Add to binder");
      expect(store.writes.map(({ method }) => method)).toEqual(["POST"]);
      expect(store.writes.at(-1)).toMatchObject({
        path: `/api/wishlists/${listId}/items/${id(6, 1)}/got`,
        body: { quantity: 1, printingId: id(4, 7), finish: "nonfoil" },
      });
      expect(store.lists[0]!.items).toHaveLength(0);
      expect(document.activeElement).toBe(container.querySelector("#wishlist-card-search"));
    });

    it("shows the no-binder hint with + and keeps the main button disabled", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { printingId: id(4, 1), finish: "nonfoil" }))]);
      store.binders = [];
      await render(listId);
      await click("Got it: Alpha");
      expect(dialog()!.textContent).toContain("No binder yet. Use + to make one.");
      expect(dialog()!.textContent).not.toContain("You have no binder yet. Make one in Collections first.");
      expect(dialog()!.querySelector('button[aria-label="New binder"]')).not.toBeNull();
      expect(button("Add to binder")!.disabled).toBe(true);
    });

    it("keeps the typed quantity when the new binder dialog is cancelled", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { quantity: 3, printingId: id(4, 1), finish: "nonfoil" }))]);
      await render(listId);
      await click("Got it: Alpha");
      const qty = dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!;
      await type(qty, "2");
      await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!.click());
      await settle();
      const inner = document.querySelector<HTMLDialogElement>("dialog.binder-dialog")!;
      expect(inner).not.toBeNull();
      await type(inner.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Draft binder");
      const cancel = [...inner.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Cancel")!;
      await act(async () => cancel.click());
      await settle();
      expect(document.querySelector("dialog.binder-dialog")).toBeNull();
      expect(dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("2");
      expect(store.binders).toHaveLength(1);
    });

    it("makes a binder on the spot, reloads, selects it and sends its id and snapshot", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { quantity: 2, printingId: id(4, 1), finish: "nonfoil" }))]);
      store.binders = [];
      await render(listId);
      await click("Got it: Alpha");
      expect(dialog()!.textContent).toContain("No binder yet. Use + to make one.");
      const qty = dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!;
      await type(qty, "2");
      await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!.click());
      await settle();
      const inner = document.querySelector<HTMLDialogElement>("dialog.binder-dialog")!;
      expect(inner).not.toBeNull();
      await type(inner.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Fresh binder");
      const create = [...inner.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Create")!;
      await act(async () => create.click());
      await settle();
      await settle();
      expect(document.querySelector("dialog.binder-dialog")).toBeNull();
      expect(store.binders).toHaveLength(1);
      const created = store.binders[0]!;
      const radio = dialog()!.querySelector<HTMLElement>(
        `[role="radio"][data-collection-id="${created.collectionId}"]`,
      )!;
      expect(radio.getAttribute("aria-checked")).toBe("true");
      await click("Add to binder");
      expect(store.writes.at(-1)).toMatchObject({
        path: `/api/wishlists/${listId}/items/${alpha}/got`,
        method: "POST",
        body: {
          quantity: 2,
          printingId: id(4, 1),
          finish: "nonfoil",
          binder: { collectionId: created.collectionId, expectedActiveSnapshotId: "head-1" },
        },
      });
    });

    it("keeps the dialog open when the save fails", async () => {
      const store = fakeStore([wants(item(1, "Alpha", { printingId: id(4, 1), finish: "nonfoil" }))]);
      await render(listId);
      await click("Got it: Alpha");
      await chooseBinder();
      store.refuse = "A binder changed in another window. Try again.";
      await click("Add to binder");
      expect(dialog()).not.toBeNull();
      expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(
        "A binder changed in another window. Try again.",
      );
      expect(button("Add to binder")!.disabled).toBe(false);
      expect(store.lists[0]!.items).toHaveLength(1);
    });

    it("validates the quantity and warns when the last copy takes its note", async () => {
      const store = fakeStore([
        wants(item(1, "Alpha", { quantity: 3, printingId: id(4, 1), finish: "nonfoil", note: "For Ana" })),
      ]);
      await render(listId);
      await click("Got it: Alpha");
      await chooseBinder();
      const input = dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!;
      expect(input.value).toBe("1");
      expect(dialog()!.textContent).toContain("Quantity (1 to 3)");
      expect(dialog()!.textContent).not.toContain("Its note goes with it.");
      for (const value of ["", "0", "4", "1.5", "-1"]) {
        await type(input, value);
        expect(button("Add to binder")!.disabled, value).toBe(true);
        expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe("Enter a whole number from 1 to 3.");
      }
      await type(input, "3");
      expect(button("Add to binder")!.disabled).toBe(false);
      expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
      expect(dialog()!.textContent).toContain("Its note goes with it.");
      await click("Add to binder");
      expect(store.lists[0]!.items).toHaveLength(0);
      expect(alerts()).toContain("Added 3 Alpha to Binder One.");
    });
  });

  it("rereads the open wishlist when another surface saves a change", async () => {
    const store = fakeStore([wants(item(1, "Alpha"))]);
    await render(listId);
    expect(document.body.textContent).toContain("Alpha");
    store.lists[0]!.items = [...store.lists[0]!.items, item(2, "Bravo")];
    await act(async () => {
      window.dispatchEvent(new Event(collectionPublicationChangedEvent));
    });
    await settle();
    expect(document.body.textContent).toContain("Bravo");
  });
});
