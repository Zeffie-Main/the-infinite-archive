// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPORT_TOAST_TIMEOUT_MS } from "./collection-export-download.js";
import { CollectionOverview } from "./CollectionOverview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const collectionId = "11111111-1111-4111-8111-111111111111";
const createdCollectionId = "44444444-4444-4444-8444-444444444444";
const registeredDeckId = "22222222-2222-4222-8222-222222222222";
const deckVersionId = "33333333-3333-4333-8333-333333333333";
const registeredDeckTile = {
  deckId: registeredDeckId,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId: deckVersionId,
  revision: 1,
  title: "Ayli, Eternal Pilgrim",
  entryCount: 3,
  commanderColors: ["W", "B"],
  commanderColorState: "known",
  artwork: null,
  registered: true,
};
const overview = {
  state: "available",
  collections: [
    {
      collectionId,
      displayName: "Alpha Binder",
      accentColor: null,
      coverImage: null,
      kind: "import",
      activeSnapshotId: "snapshot-alpha",
      totalLots: 1,
      totalQuantity: 1,
      currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
    },
  ],
};

describe("overview right-click command lifecycle", () => {
  let main: HTMLElement;
  let container: HTMLDivElement;
  let root: Root;
  let failNextCollections: boolean;
  let failBinderExport: boolean;
  let physical: unknown;
  let deckSummaries: unknown[];
  let collections: Array<Record<string, unknown>>;

  beforeEach(() => {
    failNextCollections = false;
    failBinderExport = false;
    physical = { state: "unavailable", reason: "allocation-schema-unsupported" };
    deckSummaries = [];
    collections = overview.collections;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (failBinderExport && path.includes("/export.csv")) {
          return new Response(JSON.stringify({ error: "Some lots lack the fields this CSV format requires." }), {
            status: 409,
          });
        }
        if (path.includes("/export.csv")) {
          return new Response("Binder Name,Name\r\nAlpha,Fixture Card\r\n", {
            status: 200,
            headers: { "content-type": "text/csv; charset=utf-8" },
          });
        }
        if (path.includes("/api/collection/named/collections")) {
          if (failNextCollections) {
            failNextCollections = false;
            return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
          }
          if (init?.method === "POST") {
            const { displayName } = JSON.parse(String(init.body)) as { displayName: string };
            collections = [
              ...collections,
              {
                collectionId: createdCollectionId,
                displayName,
                accentColor: null,
                coverImage: null,
                kind: "manual",
                activeSnapshotId: null,
                totalLots: 0,
                totalQuantity: 0,
                currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
              },
            ];
            return new Response(
              JSON.stringify({ collectionId: createdCollectionId, displayName, accentColor: null, coverImage: null }),
            );
          }
          return new Response(JSON.stringify({ state: "available", collections }));
        }
        if (path.includes("/api/physical/locations")) return new Response(JSON.stringify(physical));
        if (path.endsWith("/api/decks")) return new Response(JSON.stringify({ decks: deckSummaries }));
        return new Response(JSON.stringify({ state: "unavailable", reason: "allocation-schema-unsupported" }));
      }),
    );
    main = document.createElement("main");
    container = document.createElement("div");
    main.append(container);
    document.body.append(main);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    main.remove();
    vi.unstubAllGlobals();
  });

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const render = async (
    reloadSignal = 0,
    locationView: "binders" | "decks" = "binders",
    onSelectNamed: (collectionId: string) => void = () => {},
    active = true,
  ) => {
    await act(async () =>
      root.render(
        <CollectionOverview
          active={active}
          serviceAvailable
          writeToken="t"
          reloadSignal={reloadSignal}
          onSelectMain={() => {}}
          onSelectNamed={onSelectNamed}
          onImportApplied={() => {}}
          onCollectionChanged={() => {}}
          retirementPending={false}
          onRequestRetire={() => {}}
          focusImport={false}
          locationView={locationView}
          onSelectLocationView={() => {}}
        />,
      ),
    );
    await flush();
  };
  const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent ?? "").trim() === label,
    );
  const hasNewBinderDialog = () =>
    [...container.querySelectorAll("h2")].some((heading) => heading.textContent === "New binder");
  const changeInput = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("missing input value setter");
    return act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("shows no value for a 0-card binder and keeps Unknown for an unpriced binder with cards", async () => {
    collections = [
      {
        ...overview.collections[0]!,
        collectionId: createdCollectionId,
        displayName: "Empty Binder",
        totalQuantity: 0,
        currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
      },
      {
        ...overview.collections[0]!,
        totalQuantity: 2,
        currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
      },
    ];
    await render();
    const empty = container.querySelector(`[data-collection-id="${createdCollectionId}"] a`);
    const emptySummary = empty?.querySelector(".collection-overview-summary");
    expect(emptySummary?.textContent).toBe("0 Cards");
    expect(empty?.querySelector('[aria-label="Current collection value"]')).toBeNull();
    expect(emptySummary?.textContent).not.toContain("Unknown");
    const unpriced = container.querySelector(`[data-collection-id="${collectionId}"] a`);
    expect(unpriced?.querySelector(".collection-overview-summary")?.textContent).toContain("2 Cards");
    expect(unpriced?.querySelector('[aria-label="Current collection value"]')?.textContent).toBe("Unknown");
  });

  it("shows a binder's current sourced value, or Unknown when unpriced", async () => {
    collections = [
      {
        ...overview.collections[0]!,
        totalQuantity: 2,
        currentValue: { state: "known", amount: "6.50", currency: "USD", pricedLots: 1, pricedQuantity: 2 },
      },
      {
        ...overview.collections[0]!,
        collectionId: createdCollectionId,
        displayName: "Unpriced Binder",
        currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
      },
    ];
    await render();
    const priced = container.querySelector(`[data-collection-id="${collectionId}"] a`);
    expect(priced?.textContent).toContain("2 Cards");
    expect(priced?.querySelector('[aria-label="Current collection value"]')?.textContent).toBe("$6.50");
    const unpriced = container.querySelector(`[data-collection-id="${createdCollectionId}"] a`);
    expect(unpriced?.querySelector('[aria-label="Current collection value"]')?.textContent).toBe("Unknown");
  });

  // Protects walkthrough 3.2 / issue #536: Create stays on the binder list and
  // the refreshed 0-card tile, not the empty binder, is the landing point.
  it("stays on the binder list after Create and focuses the new 0-card tile", async () => {
    const onSelectNamed = vi.fn();
    await render(0, "binders", onSelectNamed);
    await act(async () => {
      document
        .querySelector("#collection-overview-title")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
        );
    });
    await act(async () => button("New binder")?.click());
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Worker Binder 536");
    await act(async () => button("Create")?.click());
    await flush();

    // The parent bumps the reload signal after Create, as main.tsx does.
    await render(1, "binders", onSelectNamed);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    expect(hasNewBinderDialog()).toBe(false);
    expect(onSelectNamed, "Create must not open the new binder").not.toHaveBeenCalled();
    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${createdCollectionId}"] a`);
    expect(tile).not.toBeNull();
    expect(tile?.textContent).toContain("0 Cards");
    expect(document.activeElement).toBe(tile);
  });

  // Protects the one-shot focus: Create from the Decks tab renders no binder
  // list, so a later unrelated summary update must not focus the stale tile.
  it("does not focus a binder created from the Decks tab after a later reload", async () => {
    const onSelectNamed = vi.fn();
    await render(0, "decks", onSelectNamed);
    await act(async () => {
      document
        .querySelector("#collection-overview-title")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
        );
    });
    await act(async () => button("New binder")?.click());
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Worker Binder 536");
    await act(async () => button("Create")?.click());
    await flush();

    // The Create reload settles with no binder list, then an unrelated reload
    // (for example Edit) renders the list again.
    await render(1, "decks", onSelectNamed);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const hidden = container.querySelector(`[data-collection-id="${createdCollectionId}"]`);
    expect(hidden).toBeNull();
    await render(2, "binders", onSelectNamed);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${createdCollectionId}"] a`);
    expect(tile).not.toBeNull();
    expect(document.activeElement).not.toBe(tile);
    expect(onSelectNamed).not.toHaveBeenCalled();
  });

  // Protects the one-shot focus from a stale read settling first: only the read
  // that still owns the request may consume the pending Create focus.
  it("keeps the pending Create focus when an aborted read settles first", async () => {
    let collections: Array<Record<string, unknown>> = overview.collections;
    let namedReads = 0;
    let releaseStale!: () => void;
    let releaseFresh!: () => void;
    let staleStarted!: () => void;
    const staleStartedPromise = new Promise<void>((resolve) => (staleStarted = resolve));
    const stale = new Promise<void>((resolve) => (releaseStale = resolve));
    const fresh = new Promise<void>((resolve) => (releaseFresh = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path.includes("/api/collection/named/collections")) {
          if (init?.method === "POST") {
            const { displayName } = JSON.parse(String(init.body)) as { displayName: string };
            collections = [
              ...collections,
              {
                collectionId: createdCollectionId,
                displayName,
                accentColor: null,
                coverImage: null,
                kind: "manual",
                activeSnapshotId: null,
                totalLots: 0,
                totalQuantity: 0,
                currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
              },
            ];
            return new Response(
              JSON.stringify({ collectionId: createdCollectionId, displayName, accentColor: null, coverImage: null }),
            );
          }
          namedReads += 1;
          if (namedReads === 2) {
            staleStarted();
            await stale;
          } else if (namedReads === 3) {
            await fresh;
          }
          return new Response(JSON.stringify({ state: "available", collections }));
        }
        if (path.includes("/api/physical/locations")) {
          return new Response(JSON.stringify({ state: "unavailable", reason: "allocation-schema-unsupported" }));
        }
        if (path.endsWith("/api/decks")) return new Response(JSON.stringify({ decks: [] }));
        return new Response(JSON.stringify({ state: "unavailable", reason: "allocation-schema-unsupported" }));
      }),
    );
    const onSelectNamed = vi.fn();
    await render(0, "binders", onSelectNamed);

    // Start a read whose result is stale, then Create while it is still open.
    const staleRead = render(1, "binders", onSelectNamed);
    await staleStartedPromise;
    await staleRead;
    await act(async () => {
      document
        .querySelector("#collection-overview-title")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
        );
    });
    await act(async () => button("New binder")?.click());
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Worker Binder 536");
    await act(async () => button("Create")?.click());
    await flush();

    // Create's read aborts the stale one. Settle the stale read first, then let
    // the current read deliver the refreshed list.
    const freshRead = render(2, "binders", onSelectNamed);
    await freshRead;
    await act(async () => {
      releaseStale();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      releaseFresh();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${createdCollectionId}"] a`);
    expect(tile).not.toBeNull();
    expect(document.activeElement).toBe(tile);
    expect(onSelectNamed).not.toHaveBeenCalled();
  });

  // Protects the dialog's delayed opener restore: its frame is queued before
  // the tile focus, so the new tile, not the toolbar button, keeps focus.
  it("keeps the new tile focused after the Create dialog restores its opener", async () => {
    const onSelectNamed = vi.fn();
    await render(0, "binders", onSelectNamed);
    const opener = button("New binder");
    expect(opener).not.toBeUndefined();
    opener!.focus();
    await act(async () => opener!.click());
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Worker Binder 536");

    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });

    await act(async () => button("Create")?.click());
    await render(1, "binders", onSelectNamed);

    const runNextFrame = async () => {
      const next = frames.entries().next();
      expect(next.done).toBe(false);
      const [id, callback] = next.value as [number, FrameRequestCallback];
      frames.delete(id);
      await act(async () => callback(0));
    };
    // The dialog's opener restore was queued at unmount, before the focus frame.
    expect(frames.size).toBe(2);
    await runNextFrame();
    await runNextFrame();
    expect(frames.size).toBe(0);

    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${createdCollectionId}"] a`);
    expect(opener!.isConnected).toBe(true);
    expect(tile).not.toBeNull();
    expect(document.activeElement).toBe(tile);
    expect(document.activeElement).not.toBe(opener);
  });

  // Protects the failed refresh: the current read renders no tile, so a later
  // unrelated reload must not revive the stale pending focus.
  it("clears the pending Create focus when the refresh fails", async () => {
    const onSelectNamed = vi.fn();
    await render(0, "binders", onSelectNamed);
    const opener = button("New binder");
    expect(opener).not.toBeUndefined();
    opener!.focus();
    await act(async () => opener!.click());
    await changeInput(container.querySelector<HTMLInputElement>(".binder-dialog-name input")!, "Worker Binder 536");
    await act(async () => button("Create")?.click());
    await flush();

    failNextCollections = true;
    await render(1, "binders", onSelectNamed);
    expect(container.textContent).toContain("Could not load collections");
    await render(2, "binders", onSelectNamed);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${createdCollectionId}"] a`);
    expect(tile).not.toBeNull();
    expect(document.activeElement).not.toBe(tile);
    expect(onSelectNamed).not.toHaveBeenCalled();
  });

  it("does not replay the last menu command when the options menu remounts after Retry", async () => {
    await render();
    expect(container.textContent).toContain("Alpha Binder");

    await act(async () => {
      document
        .querySelector("#collection-overview-title")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
        );
    });
    expect(container.querySelector('[role="menu"][aria-label="Collection actions"]')).not.toBeNull();
    await act(async () => button("New binder")?.click());
    expect(hasNewBinderDialog()).toBe(true);

    await act(async () => button("Cancel")?.click());
    expect(hasNewBinderDialog()).toBe(false);

    failNextCollections = true;
    await render(1);
    expect(container.textContent).toContain("Could not load collections");

    await act(async () => button("Retry")?.click());
    await flush();
    expect(container.textContent).toContain("Alpha Binder");
    expect(container.textContent).not.toContain("Could not load collections");
    expect(hasNewBinderDialog()).toBe(false);
  });

  // Protects the Settings guard: its handler mounts only once collections load, so a click before then must not queue a late dialog.
  it("disables Settings while collections cannot load, and opens no dialog after Retry", async () => {
    failNextCollections = true;
    await render();
    expect(container.textContent).toContain("Could not load collections");

    await act(async () => {
      document
        .querySelector("#collection-overview-title")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
        );
    });
    const settings = button("Settings");
    expect(settings?.getAttribute("aria-disabled")).toBe("true");
    expect(settings?.title).toBe("Available after collections load");
    await act(async () => settings?.click());

    await act(async () => button("Retry")?.click());
    await flush();
    expect(container.textContent).toContain("Alpha Binder");
    expect([...document.querySelectorAll("h2")].some((heading) => heading.textContent === "Collection display")).toBe(
      false,
    );
  });

  it("opens the empty menu from the workable area outside the screen and leaves fields native", async () => {
    await render();

    const empty = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: 30,
      clientY: 400,
    });
    await act(async () => void main.dispatchEvent(empty));
    expect(empty.defaultPrevented).toBe(true);
    expect(container.querySelector('[role="menu"][aria-label="Collection actions"]')).not.toBeNull();

    await act(async () => void document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(container.querySelector('[role="menu"][aria-label="Collection actions"]')).toBeNull();

    const field = document.createElement("input");
    main.append(field);
    const native = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    await act(async () => void field.dispatchEvent(native));
    expect(native.defaultPrevented).toBe(false);
    field.remove();
  });

  it("ignores retained-tab modals while blocking a visible modal", async () => {
    await render();
    const retained = document.createElement("div");
    retained.hidden = true;
    retained.innerHTML = '<section role="dialog" aria-modal="true"></section>';
    main.append(retained);
    const open = () => new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    try {
      const hiddenEvent = open();
      await act(async () => void main.dispatchEvent(hiddenEvent));
      expect(hiddenEvent.defaultPrevented).toBe(true);
      await act(async () => void document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
      retained.hidden = false;
      const visibleEvent = open();
      await act(async () => void main.dispatchEvent(visibleEvent));
      expect(visibleEvent.defaultPrevented).toBe(false);
    } finally {
      retained.remove();
    }
  });

  it("does not answer outside the active application work area", async () => {
    await render();
    const outside = document.createElement("div");
    const heading = document.createElement("h1");
    outside.append(heading);
    document.body.append(outside);

    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    await act(async () => void heading.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector('[role="menu"][aria-label="Collection actions"]')).toBeNull();
    outside.remove();
  });

  it("does not open an area menu or steal focus behind a modal backdrop", async () => {
    await render();
    const backdrop = document.createElement("div");
    backdrop.innerHTML = '<section role="dialog" aria-modal="true"><button>Cancel</button></section>';
    main.append(backdrop);
    const cancel = backdrop.querySelector("button");
    cancel?.focus();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    await act(async () => void backdrop.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector('[role="menu"][aria-label="Collection actions"]')).toBeNull();
    expect(document.activeElement).toBe(cancel);
    backdrop.remove();
  });

  it("shows the registered deck's Decks-tab details and only Export/Disassemble on its menu", async () => {
    physical = {
      state: "available",
      sourceHeads: [],
      ownedQuantity: 3,
      binderQuantity: 0,
      registeredQuantity: 3,
      locations: [
        {
          kind: "registered-deck",
          id: registeredDeckId,
          displayName: "Ayli, Eternal Pilgrim",
          quantity: 3,
          builtVersionId: deckVersionId,
          currentVersionId: deckVersionId,
        },
      ],
    };
    deckSummaries = [registeredDeckTile];
    await render(0, "decks");
    await flush();

    const tile = container.querySelector<HTMLAnchorElement>("a.deck-tile");
    expect(tile).not.toBeNull();
    expect(tile?.hasAttribute("aria-label")).toBe(false);
    expect(tile?.textContent).toContain("Ayli, Eternal Pilgrim");
    expect(tile?.textContent).toContain("Commander deck");
    expect(tile?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("White, Black");

    await act(async () => {
      tile?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
      );
    });
    const menu = [...container.querySelectorAll<HTMLElement>('[role="menu"]')].at(-1);
    expect(menu?.getAttribute("aria-label")).toBe("Ayli, Eternal Pilgrim actions");
    expect([...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) => item.textContent)).toEqual([
      "Export",
      "Disassemble",
    ]);
    // Protects the visible ⋮ entry point: the same two actions open without a right-click.
    await act(async () => {
      menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    const dots = container.querySelector<HTMLButtonElement>(".deck-box-menu__trigger");
    expect(dots?.getAttribute("aria-label")).toBe("Ayli, Eternal Pilgrim options");
    await act(async () => dots!.click());
    expect(dots?.getAttribute("aria-expanded")).toBe("true");
    const dotsMenu = [...container.querySelectorAll<HTMLElement>('[role="menu"]')].at(-1);
    expect(dotsMenu?.getAttribute("aria-label")).toBe("Ayli, Eternal Pilgrim actions");
    expect([...(dotsMenu?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) => item.textContent)).toEqual([
      "Export",
      "Disassemble",
    ]);
  });

  // Protects walkthrough 4.2: a successful binder export uses the shared bottom-right
  // toast and leaves nothing behind when the user leaves Collections.
  it("shows a binder export success as the shared bottom-right toast", async () => {
    await render();
    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${collectionId}"] a`);
    await act(async () => {
      tile?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
      );
    });
    await act(async () => button("Export")?.click());
    await flush();

    const toast = container.querySelector<HTMLElement>(".deck-message");
    expect(toast?.getAttribute("role")).toBe("status");
    expect(toast?.textContent).toContain("Downloaded Alpha Binder CSV.");
    expect(container.querySelector(".collection-options__notice")).toBeNull();

    await render(0, "binders", () => {}, false);
    await render();
    expect(container.querySelector(".deck-message")).toBeNull();
  });

  // The success toast owns a timer; the failure toast keeps its Dismiss button.
  it("times out a successful binder export toast", async () => {
    await render();
    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${collectionId}"] a`);
    await act(async () => {
      tile?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
      );
    });
    vi.useFakeTimers();
    try {
      await act(async () => button("Export")?.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(container.querySelector<HTMLElement>(".deck-message")?.getAttribute("role")).toBe("status");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EXPORT_TOAST_TIMEOUT_MS);
      });
      expect(container.querySelector(".deck-message")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // Protects the walkthrough 4.2 failure: a refused binder export names the reason in the shared bottom-right toast, not the page-top notice.
  it("shows a failed binder export as the shared bottom-right toast", async () => {
    failBinderExport = true;
    await render();

    const tile = container.querySelector<HTMLAnchorElement>(`[data-collection-id="${collectionId}"] a`);
    await act(async () => {
      tile?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
      );
    });
    await act(async () => button("Export")?.click());
    await flush();

    const toast = container.querySelector<HTMLElement>(".deck-message");
    expect(toast?.getAttribute("role")).toBe("alert");
    expect(toast?.textContent).toContain("Export failed: Some lots lack the fields this CSV format requires.");
    expect(container.querySelector(".collection-options__notice")).toBeNull();

    await act(async () => toast?.querySelector<HTMLButtonElement>("button")?.click());
    expect(container.querySelector(".deck-message")).toBeNull();
  });

  it("crops a binder cover from its stored type line and leaves other covers unchanged", async () => {
    const ids = [
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
      "77777777-7777-4777-8777-777777777777",
      "88888888-8888-4888-8888-888888888888",
    ];
    const cover = (index: number) => `/api/images/90000000-0000-4000-8000-00000000000${index}/0/normal`;
    collections = [
      {
        ...overview.collections[0]!,
        collectionId: ids[0],
        displayName: "Saga binder",
        coverImage: cover(1),
        coverTypeLine: "Enchantment — Saga",
      },
      {
        ...overview.collections[0]!,
        collectionId: ids[1],
        displayName: "Creature binder",
        coverImage: cover(2),
        coverTypeLine: "Creature — Elf",
      },
      {
        ...overview.collections[0]!,
        collectionId: ids[2],
        displayName: "Unknown type binder",
        coverImage: cover(3),
        coverTypeLine: null,
      },
      {
        ...overview.collections[0]!,
        collectionId: ids[3],
        displayName: "Old API binder",
        coverImage: cover(4),
      },
    ];
    (window as Window & { happyDOM?: { setURL(url: string): void } }).happyDOM?.setURL("http://localhost/");
    await render();
    const image = (id: string) =>
      container.querySelector<HTMLImageElement>(`[data-collection-id="${id}"] img.collection-overview-cover`);
    expect(image(ids[0]!)?.classList.contains("card-crop--saga")).toBe(true);
    expect(image(ids[0]!)?.classList.contains("card-crop")).toBe(true);
    for (const id of ids.slice(1)) expect(image(id!)?.classList.contains("card-crop"), id).toBe(false);
  });
});
