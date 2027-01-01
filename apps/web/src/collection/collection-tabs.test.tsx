// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionOverview } from "./CollectionOverview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const binderId = id(1);
const deckId = id(2);
const versionId = id(3);

const binder = {
  collectionId: binderId,
  displayName: "Alpha Binder",
  accentColor: null,
  coverImage: null,
  kind: "import" as const,
  activeSnapshotId: "snapshot-alpha",
  totalLots: 1,
  totalQuantity: 3,
  currentValue: { state: "unknown" as const, reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
};

const deck = {
  kind: "registered-deck" as const,
  id: deckId,
  displayName: "Registered Deck",
  quantity: 1,
  builtVersionId: versionId,
  currentVersionId: versionId,
};

const facts = {
  versionId,
  priceSummary: { state: "complete", amount: "6.50", currency: "USD", pricedQuantity: 1, totalQuantity: 1 },
  facts: [],
};

type PhysicalBody = ReturnType<typeof physical> | { state: "unavailable"; reason: "allocation-schema-unsupported" };

function physical(locations: Array<typeof deck>) {
  const registeredQuantity = locations.reduce((sum, location) => sum + location.quantity, 0);
  return {
    state: "available" as const,

    sourceHeads: [],
    ownedQuantity: registeredQuantity,
    binderQuantity: 0,
    registeredQuantity,
    locations,
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body));

describe("Collections overview tabs and New binder control", () => {
  let container: HTMLDivElement;
  let root: Root;
  let collections: Array<typeof binder>;
  let locations: Array<typeof deck>;
  let physicalBody: PhysicalBody;
  let physicalMode: "ok" | "hold";
  let heldPhysical: Array<() => void>;
  let initialView: "binders" | "decks";

  beforeEach(() => {
    collections = [];
    locations = [];
    physicalBody = physical(locations);
    physicalMode = "ok";
    heldPhysical = [];
    initialView = "binders";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/collection/named/collections") return json({ state: "available", collections });
        if (path === "/api/physical/locations") {
          if (physicalMode === "hold") await new Promise<void>((resolve) => heldPhysical.push(resolve));
          return json(physicalBody);
        }
        if (path.endsWith("/facts")) return json(facts);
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

  function Harness() {
    const [view, setView] = useState<"binders" | "decks">(initialView);
    return (
      <CollectionOverview
        active
        serviceAvailable
        writeToken="t"
        reloadSignal={0}
        onSelectMain={() => {}}
        onSelectNamed={() => {}}
        onImportApplied={() => {}}
        onCollectionChanged={() => {}}
        retirementPending={false}
        onRequestRetire={() => {}}
        focusImport={false}
        locationView={view}
        onSelectLocationView={setView}
      />
    );
  }

  const render = () => act(async () => root.render(<Harness />));
  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const tabs = () => container.querySelector(".page-tabs");
  const tabButton = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(".page-tabs button")].find(
      (button) => button.textContent === label,
    )!;
  const newBinder = () => container.querySelector<HTMLButtonElement>('button[aria-label="New binder"]')!;

  it("shows the text New binder control and No binders yet with neither binders nor decks", async () => {
    await render();
    await flush();
    expect(tabs()).toBeNull();
    expect(container.textContent).toContain("No binders yet");
    expect(newBinder().textContent?.trim()).toBe("New binder");
    expect(newBinder().querySelector("svg")).not.toBeNull();
    const actions = newBinder().parentElement!;
    expect(actions.className).toBe("collection-options__actions");
    expect(actions.lastElementChild).toBe(container.querySelector('button[aria-label="Collection options"]'));
  });

  it("shows New binder and Import your collection under No binders yet, and New binder opens the dialog", async () => {
    await render();
    await flush();
    const empty = container.querySelector(".collection-empty")!;
    expect(empty.querySelector("h3")?.textContent).toBe("No binders yet");
    const primary = empty.querySelector<HTMLButtonElement>(".primary-button")!;
    expect(primary.textContent?.trim()).toBe("New binder");
    const secondary = empty.querySelector<HTMLButtonElement>(".secondary-button")!;
    expect(secondary.textContent?.trim()).toBe("Import your collection");
    await act(async () => primary.click());
    await flush();
    expect(
      [...container.querySelectorAll("h2")].some((heading) => heading.textContent === "New binder"),
      "New binder opens the New binder dialog",
    ).toBe(true);
  });

  it("shows the icon-only control and no tabs when a binder has no decks", async () => {
    collections = [binder];
    await render();
    await flush();
    expect(tabs()).toBeNull();
    expect(newBinder().textContent?.trim()).toBe("");
    expect(newBinder().querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain("Alpha Binder");
    expect(container.textContent).toContain("3 Cards");
    expect(container.textContent).not.toContain("3 cards across 1 binder");
  });

  it("shows individual binder counts without an aggregate overview line", async () => {
    collections = [binder, { ...binder, collectionId: id(4), displayName: "Beta Binder", totalQuantity: 4 }];
    await render();
    await flush();
    expect(container.textContent).toContain("Alpha Binder");
    expect(container.textContent).toContain("3 Cards");
    expect(container.textContent).toContain("Beta Binder");
    expect(container.textContent).toContain("4 Cards");
    expect(container.textContent).not.toContain("7 cards across 2 binders");
    expect(container.textContent).not.toContain("Main collection");
  });

  it("shows tabs and the icon-only control when binders and decks exist", async () => {
    collections = [binder];
    locations = [deck];
    physicalBody = physical(locations);
    await render();
    await flush();
    expect(tabs()).not.toBeNull();
    expect(tabs()!.querySelector('[aria-pressed="true"]')?.textContent).toBe("Binders");
    expect(newBinder().textContent?.trim()).toBe("");
    expect(container.textContent).toContain("Alpha Binder");
  });

  it("keeps registered decks in Decks with no binders and shows the text control on Binders", async () => {
    collections = [];
    locations = [deck];
    physicalBody = physical(locations);
    await render();
    await flush();
    expect(tabs()).not.toBeNull();
    expect(tabs()!.querySelector('[aria-pressed="true"]')?.textContent).toBe("Binders");
    expect(container.textContent).toContain("No binders yet");
    expect(newBinder().textContent?.trim()).toBe("New binder");

    await act(async () => {
      [...container.querySelectorAll("button")].find((button) => button.textContent === "Decks")!.click();
    });
    await flush();
    expect(tabs()!.querySelector('[aria-pressed="true"]')?.textContent).toBe("Decks");
    expect(container.textContent).toContain("Registered Deck");
    expect(container.textContent).not.toContain("No binders yet");
  });

  it("keeps a Decks route with a plain message when copy locations are unavailable", async () => {
    initialView = "decks";
    physicalBody = { state: "unavailable", reason: "allocation-schema-unsupported" };
    await render();
    await flush();
    expect(tabs()).not.toBeNull();
    expect(tabs()!.querySelector('[aria-pressed="true"]')?.textContent).toBe("Decks");
    expect(container.textContent).toContain("Registered decks are unavailable");
    expect(container.textContent).not.toContain("No binders yet");
  });

  it("keeps the Decks tab reachable after an unavailable read", async () => {
    physicalBody = { state: "unavailable", reason: "allocation-schema-unsupported" };
    await render();
    await flush();
    expect(tabs()).not.toBeNull();
    expect(tabButton("Binders").getAttribute("aria-pressed")).toBe("true");

    await act(async () => tabButton("Decks").click());
    await flush();
    expect(tabButton("Decks").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Registered decks are unavailable");

    await act(async () => tabButton("Binders").click());
    await flush();
    expect(tabs()).not.toBeNull();
    expect(tabButton("Binders").getAttribute("aria-pressed")).toBe("true");

    await act(async () => tabButton("Decks").click());
    await flush();
    expect(tabButton("Decks").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Registered decks are unavailable");
  });

  it("keeps Binders content hidden while a Decks route waits for copy locations", async () => {
    collections = [binder];
    initialView = "decks";
    physicalMode = "hold";
    await render();
    await flush();
    expect(container.textContent).toContain("Loading registered decks");
    expect(container.textContent).not.toContain("Alpha Binder");
    expect(container.textContent).not.toContain("No binders yet");
    expect(tabs()).toBeNull();

    locations = [deck];
    physicalBody = physical(locations);
    await act(async () => {
      heldPhysical.shift()!();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(container.textContent).toContain("Registered Deck");
    expect(container.textContent).not.toContain("Alpha Binder");
    expect(container.textContent).not.toContain("No binders yet");
    expect(tabButton("Decks").getAttribute("aria-pressed")).toBe("true");
  });
});
