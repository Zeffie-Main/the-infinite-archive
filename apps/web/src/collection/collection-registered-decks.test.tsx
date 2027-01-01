// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionOverview } from "./CollectionOverview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;

function physical(count: number) {
  return {
    state: "available",
    sourceHeads: [],
    ownedQuantity: count,
    binderQuantity: 0,
    registeredQuantity: count,
    locations: Array.from({ length: count }, (_, index) => ({
      kind: "registered-deck",
      id: id(index + 1),
      displayName: `Deck ${index + 1}`,
      quantity: 1,
      builtVersionId: id(100 + index),
      currentVersionId: id(100 + index),
    })),
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body));

describe("registered decks on the Collections Decks tab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let physicalCount: number;
  let physicalMode: "ok" | "hold";
  let physicalFailure: boolean;
  let physicalUnsupported: boolean;
  let physicalBody: ReturnType<typeof physical> | null;
  let heldPhysical: Array<() => void>;
  let deckSummaries: unknown[];
  let deckMode: "ok" | "hold" | "error";
  let deckSignals: AbortSignal[];
  let heldDeck: Array<() => void>;

  beforeEach(() => {
    physicalCount = 7;
    physicalMode = "ok";
    physicalFailure = false;
    physicalUnsupported = false;
    physicalBody = null;
    heldPhysical = [];
    deckSummaries = [];
    deckMode = "ok";
    deckSignals = [];
    heldDeck = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/collection/named/collections") return json({ state: "available", collections: [] });
        if (path === "/api/physical/locations") {
          if (physicalMode === "hold") await new Promise<void>((resolve) => heldPhysical.push(resolve));
          if (physicalFailure) return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
          if (physicalUnsupported) return json({ state: "unavailable", reason: "allocation-schema-unsupported" });
          return json(physicalBody ?? physical(physicalCount));
        }
        if (path.endsWith("/api/decks")) {
          const signal = init?.signal;
          if (signal) {
            deckSignals.push(signal);
            signal.addEventListener("abort", () => heldDeck.forEach((resolve) => resolve()), { once: true });
          }
          if (deckMode === "error")
            return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
          if (deckMode === "hold") await new Promise<void>((resolve) => heldDeck.push(resolve));
          return json({ decks: deckSummaries });
        }
        return new Response("{}", { status: 500 });
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const overview = (
    locationView: "binders" | "decks",
    onSelectLocationView = () => {},
    reloadSignal = 0,
    active = true,
  ) => (
    <CollectionOverview
      active={active}
      serviceAvailable
      writeToken="t"
      reloadSignal={reloadSignal}
      onSelectMain={() => {}}
      onSelectNamed={() => {}}
      onImportApplied={() => {}}
      onCollectionChanged={() => {}}
      retirementPending={false}
      onRequestRetire={() => {}}
      focusImport={false}
      locationView={locationView}
      onSelectLocationView={onSelectLocationView}
    />
  );

  const render = (locationView: "binders" | "decks", onSelectLocationView?: () => void, reloadSignal = 0) =>
    act(async () => root.render(overview(locationView, onSelectLocationView, reloadSignal)));
  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const deckLinks = () => [...container.querySelectorAll<HTMLAnchorElement>('a[href^="#decks/"]')];

  const deckTile = (index: number, title: string) => ({
    deckId: id(index),
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId: id(100 + index),
    revision: 1,
    title,
    entryCount: 1,
    commanderColors: ["W", "B"],
    commanderColorState: "known",
    artwork: null,
    registered: true,
  });

  it("lists registered decks without per-deck prices", async () => {
    physicalBody = physical(2);
    await render("decks");
    await flush();
    expect(deckLinks()).toHaveLength(2);
    expect(container.textContent).toContain("Deck 1Commander deck");
    expect(container.textContent).not.toContain("Value:");
  });

  it("shows the current Decks-tab summary on the registered tile", async () => {
    physicalBody = physical(1);
    physicalBody.locations[0]!.builtVersionId = id(999);
    deckSummaries = [deckTile(1, "Current deck head")];
    await render("decks");
    await flush();
    const tile = container.querySelector("a.deck-tile");
    expect(tile?.hasAttribute("aria-label")).toBe(false);
    expect(tile?.textContent).toContain("Current deck head");
    expect(tile?.textContent).toContain("Commander deck");
    expect(tile?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("White, Black");
  });

  it("falls back to the plain registered name when the Decks-tab summary read fails", async () => {
    deckMode = "error";
    await render("decks");
    await flush();
    const tile = container.querySelector("a.deck-tile");
    expect(tile?.hasAttribute("aria-label")).toBe(false);
    expect(tile?.textContent).toContain("Deck 1Commander deck");
    expect(tile?.querySelector("img")).toBeNull();
  });

  it("retains known summaries through a transient failure and retries when re-entering", async () => {
    deckSummaries = [deckTile(1, "Known deck")];
    await render("decks");
    await flush();
    deckMode = "error";
    await render("binders");
    await render("decks");
    await flush();
    expect(deckLinks()[0]?.textContent).toContain("Known deck");
    deckMode = "ok";
    deckSummaries = [deckTile(1, "Recovered deck")];
    await render("binders");
    await render("decks");
    await flush();
    expect(deckLinks()[0]?.textContent).toContain("Recovered deck");
  });

  it("refreshes only for visible activation, not an unrelated overview refresh", async () => {
    await act(async () => root.render(overview("decks", undefined, 0, false)));
    await flush();
    expect(deckSignals).toHaveLength(0);
    await render("binders");
    await flush();
    expect(deckSignals).toHaveLength(0);
    await render("decks");
    await flush();
    expect(deckSignals).toHaveLength(1);
    await render("decks", undefined, 1);
    await flush();
    expect(deckSignals).toHaveLength(1);
    await act(async () => root.render(overview("decks", undefined, 1, false)));
    await render("decks", undefined, 1);
    await flush();
    expect(deckSignals).toHaveLength(2);
  });

  it("aborts the old summary read when the registered build key changes, and on unmount", async () => {
    deckMode = "hold";
    physicalCount = 1;
    await render("decks");
    await flush();
    expect(deckSignals).toHaveLength(1);

    physicalCount = 2;
    await render("decks", undefined, 1);
    await flush();
    expect(deckSignals).toHaveLength(2);
    expect(deckSignals[0]?.aborted).toBe(true);

    // Unmount while the second read is still pending; the cleanup must abort it.
    await act(async () => root.unmount());
    expect(deckSignals[1]?.aborted).toBe(true);
    heldDeck.splice(0).forEach((resolve) => resolve());
    await flush();
    root = createRoot(container);
  });

  it("replaces a Decks route with Binders once an empty location list settles", async () => {
    physicalCount = 0;
    physicalMode = "hold";
    const onSelectLocationView = vi.fn();
    await render("decks", onSelectLocationView);
    await flush();
    expect(onSelectLocationView).not.toHaveBeenCalled();

    await act(async () => {
      heldPhysical.shift()!();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(onSelectLocationView).toHaveBeenCalledWith("binders");
    expect(container.textContent).not.toContain("Copy counts unavailable");
  });

  it("keeps a Decks route when the location read fails", async () => {
    physicalFailure = true;
    const onSelectLocationView = vi.fn();
    await render("decks", onSelectLocationView);
    await flush();
    expect(onSelectLocationView).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Copy counts unavailable");
    expect(container.textContent).toContain("Registered decks are unavailable");
    expect(container.querySelector(".page-tabs")).not.toBeNull();
  });

  it("keeps a Decks route with a plain message when the location list is unsupported", async () => {
    physicalUnsupported = true;
    const onSelectLocationView = vi.fn();
    await render("decks", onSelectLocationView);
    await flush();
    expect(onSelectLocationView).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Registered decks are unavailable");
    expect(container.querySelector(".page-tabs")).not.toBeNull();
  });
});
