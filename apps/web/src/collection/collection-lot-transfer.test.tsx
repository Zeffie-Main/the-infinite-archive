// @vitest-environment happy-dom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionItem } from "../shared/types.js";
import { CollectionLotTransferDialog } from "./collection-lot-transfer-dialog.js";
import { CollectionScreen } from "./CollectionScreen.js";
import { collectionPublicationChangedEvent } from "./collection-publication-signal.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALPHA = "11111111-1111-4111-8111-111111111111";
const TRADES = "22222222-2222-4222-8222-222222222222";
const NEW_BINDER = "22222222-2222-4222-8222-222222222223";
const SOL_RING = "33333333-3333-4333-8333-333333333331";
const FOREST = "33333333-3333-4333-8333-333333333332";
const REMAINING = "33333333-3333-4333-8333-333333333333";
const NEXT_HEAD = "55555555-5555-4555-8555-555555555555";
const JOINED = "33333333-3333-4333-8333-333333333334";

const card = (lotId: string, cardName: string, quantity: number) => ({
  lotId,
  cardName,
  setCode: "tst",
  setName: "Test Fixture Set",
  collectorNumber: "001",
  finish: "nonfoil",
  condition: "near-mint",
  language: "en",
  quantity,
  printingId: "44444444-4444-4444-8444-444444444444",
});
const overview = (collectionId: string, displayName: string) => ({
  collectionId,
  displayName,
  kind: "manual",
  accentColor: null,
  coverImage: null,
  activeSnapshotId: `${collectionId}-head`,
  totalLots: 1,
  totalQuantity: 1,
  currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
});

let container: HTMLDivElement;
let root: Root;
let cards: ReturnType<typeof card>[];
let head: string;
let others: ReturnType<typeof overview>[];
let writes: Record<string, unknown>[];
let createdBinders: Array<Record<string, unknown>>;
let collectionReads: number;
let answer: () => Response | Promise<Response>;

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 30)));
const row = (lotId: string) => container.querySelector<HTMLElement>(`[data-lot-id="${lotId}"]`);
const picture = (lotId: string) => row(lotId)!.querySelector<HTMLElement>(".browse-tile-image")!;
const entries = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const dialog = () => document.querySelector("dialog");
const button = (name: string) =>
  [...dialog()!.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name)!;
const quantity = () => dialog()!.querySelector<HTMLInputElement>('input[type="number"]');

const click = async (element: HTMLElement) => {
  await act(async () => element.click());
  await flush();
};
const type = async (value: string) => {
  const input = quantity()!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
};
const openMenu = async (lotId: string) => {
  await act(async () =>
    row(lotId)!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 9, clientY: 9 }),
    ),
  );
  await flush();
};
const openDialog = async (lotId: string, entry: number) => {
  await openMenu(lotId);
  await click(entries()[entry]!);
};
const chooseTrades = () => click(dialog()!.querySelector<HTMLElement>('input[type="radio"], [role="radio"]')!);

/** The app shell's part: a changed binder raises the reload signal. */
function Shell() {
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const changed = () => setReload((current) => current + 1);
    window.addEventListener(collectionPublicationChangedEvent, changed);
    return () => window.removeEventListener(collectionPublicationChangedEvent, changed);
  }, []);
  return (
    <CollectionScreen
      writeToken="token"
      serviceAvailable
      browserOnline
      collectionReloadSignal={reload}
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

beforeEach(async () => {
  cards = [card(SOL_RING, "Sol Ring", 3), card(FOREST, "Forest", 1)];
  head = `${ALPHA}-head`;
  others = [overview(TRADES, "Trades")];
  writes = [];
  createdBinders = [];
  collectionReads = 0;
  answer = () => Response.json({ error: "No answer set" }, { status: 500 });
  vi.stubGlobal("fetch", async (path: string, options?: RequestInit) => {
    const url = new URL(path, "http://127.0.0.1");
    if (options?.method === "POST" && url.pathname === "/api/collection/named/collections") {
      const body = JSON.parse(String(options.body)) as {
        displayName: string;
        accentColor: string;
        coverImage: string | null;
      };
      createdBinders.push(body);
      const created = overview(NEW_BINDER, body.displayName);
      others = [...others, created];
      return Response.json({
        collectionId: NEW_BINDER,
        displayName: body.displayName,
        accentColor: body.accentColor,
        coverImage: body.coverImage,
      });
    }
    if (options?.method === "POST") {
      writes.push({ path: url.pathname, ...JSON.parse(String(options.body)) });
      return answer();
    }
    if (url.pathname === "/api/collection/named/collections") {
      collectionReads += 1;
      return Response.json({ state: "available", collections: [overview(ALPHA, "Alpha"), ...others] });
    }
    if (url.pathname === `/api/collection/named/collections/${ALPHA}`) {
      const total = cards.reduce((sum, item) => sum + item.quantity, 0);
      return Response.json({
        ...overview(ALPHA, "Alpha"),
        activeSnapshotId: head,
        previousSnapshotId: null,
        totalLots: cards.length,
        totalQuantity: total,
        matchingLots: cards.length,
        matchingQuantity: total,
        offset: 0,
        limit: 60,
        items: cards,
      });
    }
    if (url.pathname === "/api/decks") return Response.json({ decks: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Shell />));
  await flush();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The binder after one write, as the server would answer it. */
const accept = (action: "move" | "remove", count: number, next: typeof cards) => {
  answer = () => {
    cards = next;
    head = NEXT_HEAD;
    return Response.json({
      action,
      collectionId: ALPHA,
      lotId: SOL_RING,
      quantity: count,
      snapshotId: head,
      remainingLotId: next.some((item) => item.lotId === REMAINING) ? REMAINING : null,
      target: action === "remove" ? null : { collectionId: TRADES, snapshotId: NEXT_HEAD, lotId: JOINED },
    });
  };
};

/** Holds the write answer so the test can move focus before the new row renders. */
const pendingAccept = (action: "move" | "remove", count: number, next: typeof cards) => {
  let release!: () => void;
  answer = () =>
    new Promise<Response>((resolve) => {
      release = () => {
        cards = next;
        head = NEXT_HEAD;
        resolve(
          Response.json({
            action,
            collectionId: ALPHA,
            lotId: SOL_RING,
            quantity: count,
            snapshotId: head,
            remainingLotId: next.some((item) => item.lotId === REMAINING) ? REMAINING : null,
            target: action === "remove" ? null : { collectionId: TRADES, snapshotId: NEXT_HEAD, lotId: JOINED },
          }),
        );
      };
    });
  return () => release();
};

describe("binder card actions", () => {
  it("offers move, copy, wishlist and remove in that order on right-click", async () => {
    await openMenu(SOL_RING);
    expect(entries().map((entry) => entry.textContent)).toEqual([
      "Move to binder…",
      "Copy to binder…",
      "Add to wishlist…",
      "Remove from binder…",
    ]);
    expect(entries().map((entry) => entry.getAttribute("aria-disabled") === "true")).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("disables move and copy when no other binder exists", async () => {
    others = [];
    await openMenu(SOL_RING);
    expect(entries().map((entry) => entry.getAttribute("aria-disabled") === "true")).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(entries()[0]!.title).toBe("There is no other binder.");
  });

  it.each([{ key: "ContextMenu" }, { key: "F10", shiftKey: true }])(
    "opens from the keyboard with $key and gives focus back",
    async (init) => {
      const card = picture(SOL_RING);
      card.focus();
      await act(async () =>
        card.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true })),
      );
      await flush();
      expect(entries()).toHaveLength(4);
      expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
      await act(async () =>
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      await flush();
      expect(entries()).toHaveLength(0);
      expect(document.activeElement).toBe(card);

      await openDialog(SOL_RING, 3);
      await click(button("Cancel"));
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(picture(SOL_RING));
    },
  );

  it("accepts only a whole quantity from 1 to the held copies", async () => {
    await openDialog(SOL_RING, 3);
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Remove from Alpha?");
    expect(dialog()!.textContent).toContain("Sol Ring");
    expect(quantity()!.value).toBe("1");
    for (const value of ["", "0", "4", "1.5", "-1"]) {
      await type(value);
      expect(button("Remove").disabled, value).toBe(true);
      expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("Enter a whole number from 1 to 3.");
    }
    await type("3");
    expect(button("Remove").disabled).toBe(false);
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
  });

  it("asks for no quantity when one copy is held", async () => {
    await openDialog(FOREST, 3);
    expect(quantity()).toBeNull();
    expect(button("Remove").disabled).toBe(false);
  });

  it("moves copies to the chosen binder, updates the row and focuses it", async () => {
    accept("move", 1, [card(REMAINING, "Sol Ring", 2), card(FOREST, "Forest", 1)]);
    await openDialog(SOL_RING, 0);
    expect(dialog()!.textContent).not.toContain("Alpha");
    expect(button("Move").disabled).toBe(true);
    await chooseTrades();
    await click(button("Move"));
    expect(writes).toEqual([
      {
        path: `/api/collection/named/collections/${ALPHA}/lots/${SOL_RING}/transfer`,
        action: "move",
        expectedActiveSnapshotId: `${ALPHA}-head`,
        quantity: 1,
        target: { collectionId: TRADES, expectedActiveSnapshotId: `${TRADES}-head` },
      },
    ]);
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain("Moved 1 Sol Ring to Trades.");
    expect(row(SOL_RING)).toBeNull();
    expect(document.activeElement).toBe(picture(REMAINING));
  });

  it("focuses the neighbour after the last copies are removed", async () => {
    accept("remove", 3, [card(FOREST, "Forest", 1)]);
    await openDialog(SOL_RING, 3);
    await type("3");
    await click(button("Remove"));
    expect(container.textContent).toContain("Removed 3 Sol Ring from Alpha.");
    expect(row(SOL_RING)).toBeNull();
    expect(document.activeElement).toBe(picture(FOREST));
  });

  it("focuses the new lot row when the first frame runs before React draws it", async () => {
    // The old animation-frame lookup ran before the commit that renders the
    // new lot row; the layout effect waits for that commit.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    accept("move", 1, [card(REMAINING, "Sol Ring", 2), card(FOREST, "Forest", 1)]);
    await openDialog(SOL_RING, 0);
    await chooseTrades();
    await click(button("Move"));
    expect(row(SOL_RING)).toBeNull();
    expect(document.activeElement).toBe(picture(REMAINING));
  });

  it("keeps focus on the search box when the user moved it before the new row appeared", async () => {
    const release = pendingAccept("move", 1, [card(REMAINING, "Sol Ring", 2), card(FOREST, "Forest", 1)]);
    await openDialog(SOL_RING, 0);
    await chooseTrades();
    await click(button("Move"));
    const search = container.querySelector<HTMLInputElement>(`#collection-named-${ALPHA}-collection-search`)!;
    await act(async () => search.focus());
    expect(document.activeElement).toBe(search);
    await act(async () => release());
    await flush();
    expect(row(REMAINING)).not.toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it("asks for a reload when a binder changed elsewhere, then shows the current cards", async () => {
    answer = () => Response.json({ error: "stale", code: "stale-source-head" }, { status: 409 });
    await openDialog(SOL_RING, 1);
    await chooseTrades();
    await click(button("Copy"));
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe(
      "A binder changed in another window. Reload the binder and try again.",
    );
    expect(button("Copy")).toBeUndefined();
    cards = [card(FOREST, "Forest", 1)];
    await click(button("Reload binder"));
    expect(dialog()).toBeNull();
    expect(row(SOL_RING)).toBeNull();
    expect(row(FOREST)).not.toBeNull();
  });
});

describe("creating a binder from the transfer dialog", () => {
  const transferDialog = () => document.querySelector<HTMLDialogElement>("dialog.collection-retirement-dialog");
  const binderDialog = () => document.querySelector<HTMLDialogElement>("dialog.binder-dialog");
  const binderButton = (name: string) =>
    [...(binderDialog()?.querySelectorAll("button") ?? [])].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name,
    )!;
  const plusButton = () => transferDialog()!.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!;
  const transferButton = (name: string) =>
    [...transferDialog()!.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)!;
  const nameInput = () => binderDialog()!.querySelector<HTMLInputElement>(".binder-dialog-name input")!;
  const setName = async (value: string) => {
    const input = nameInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
  };
  const renderTransfer = async (onClose = () => {}) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () =>
      root.render(
        <CollectionLotTransferDialog
          action="move"
          item={card(SOL_RING, "Sol Ring", 3) as unknown as CollectionItem}
          collectionId={ALPHA}
          binderName="Alpha"
          expectedActiveSnapshotId={`${ALPHA}-head`}
          writeToken="token"
          trigger={null}
          onClose={onClose}
          onReload={() => {}}
          onDone={() => {}}
        />,
      ),
    );
    await flush();
  };

  it("shows the + control and the new message with an empty list, then creates, selects and sends it", async () => {
    others = [];
    await renderTransfer();
    expect(transferDialog()!.textContent).toContain("No binder yet. Use + to make one.");
    expect(transferDialog()!.textContent).not.toContain("There is no other binder.");
    expect(plusButton()).toBeDefined();
    expect(transferButton("Move").disabled).toBe(true);
    await type("2");
    const readsBefore = collectionReads;
    await click(plusButton());
    expect(binderDialog()).not.toBeNull();
    await setName("Fresh binder");
    await click(binderButton("Create"));
    await flush();
    expect(binderDialog()).toBeNull();
    expect(collectionReads).toBe(readsBefore + 1);
    const selected = transferDialog()!.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!;
    expect(selected.getAttribute("data-collection-id")).toBe(NEW_BINDER);
    expect(quantity()!.value).toBe("2");
    expect(transferButton("Move").disabled).toBe(false);
    answer = () =>
      Response.json({
        action: "move",
        collectionId: ALPHA,
        lotId: SOL_RING,
        quantity: 2,
        snapshotId: NEXT_HEAD,
        remainingLotId: null,
        target: { collectionId: NEW_BINDER, snapshotId: `${NEW_BINDER}-head`, lotId: JOINED },
      });
    await click(transferButton("Move"));
    expect(writes).toEqual([
      {
        path: `/api/collection/named/collections/${ALPHA}/lots/${SOL_RING}/transfer`,
        action: "move",
        expectedActiveSnapshotId: `${ALPHA}-head`,
        quantity: 2,
        target: { collectionId: NEW_BINDER, expectedActiveSnapshotId: `${NEW_BINDER}-head` },
      },
    ]);
  });

  it("keeps the new binder name outside the transfer form so Enter cannot transfer the card", async () => {
    await renderTransfer();
    await chooseTrades();
    await click(plusButton());
    const input = nameInput();
    expect(input.form).toBeNull();
    await setName("Enter binder");
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })),
    );
    await flush();
    expect(writes).toEqual([]);
    expect(createdBinders.map((binder) => binder.displayName)).toEqual(["Enter binder"]);
  });

  it("keeps the typed quantity when the new binder dialog is cancelled and returns focus inside", async () => {
    await renderTransfer();
    await type("2");
    await click(plusButton());
    await setName("Draft binder");
    await click(binderButton("Cancel"));
    await flush();
    expect(binderDialog()).toBeNull();
    expect(transferDialog()!.open).toBe(true);
    expect(quantity()!.value).toBe("2");
    expect(createdBinders).toEqual([]);
    expect(transferDialog()!.contains(document.activeElement)).toBe(true);
  });

  it("keeps the outer dialog open when Escape, Tab or a cancel act inside the binder dialog", async () => {
    const onClose = vi.fn();
    await renderTransfer(onClose);
    await click(plusButton());
    const input = nameInput();
    await act(async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(binderDialog()!.open).toBe(true);
    expect(binderDialog()!.contains(document.activeElement)).toBe(true);
    expect(transferDialog()!.open).toBe(true);

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(binderDialog()).toBeNull();
    expect(transferDialog()!.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(transferDialog()!.contains(document.activeElement)).toBe(true);

    await click(plusButton());
    const inner = binderDialog()!;
    await act(async () => {
      inner.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(binderDialog()).toBeNull();
    expect(transferDialog()!.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(transferDialog()!.contains(document.activeElement)).toBe(true);
  });
});
