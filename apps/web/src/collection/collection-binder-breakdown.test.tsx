// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveCollectionDisplayPreferences } from "./collection-display-preferences.js";
import { CollectionScreen } from "./CollectionScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  readApiJson: vi.fn(),
  readApiCsv: vi.fn(),
  writeApiJson: vi.fn(),
  parseWire: vi.fn((_schema: unknown, value: unknown) => value),
}));
vi.mock("../api/client.js", () => api);

const ALPHA = "11111111-1111-4111-8111-111111111111";
const BRAVO = "22222222-2222-4222-8222-222222222222";
const none = { quantity: 0, value: "0.00" };

function detail(collectionId: string, totalQuantity: number, snapshot = `${collectionId}-snapshot`) {
  return {
    collectionId,
    displayName: collectionId === ALPHA ? "Alpha" : "Bravo",
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: snapshot,
    previousSnapshotId: null,
    totalLots: totalQuantity,
    totalQuantity,
    matchingLots: totalQuantity,
    matchingQuantity: totalQuantity,
    currentValue: { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
    offset: 0,
    limit: 60,
    items:
      totalQuantity === 0
        ? []
        : [
            {
              lotId: `${collectionId}-lot`,
              cardName: `Fixture Card ${collectionId === ALPHA ? "Alpha" : "Bravo"}`,
              setCode: "tst",
              setName: "Test Fixture Set",
              collectorNumber: "001",
              finish: "nonfoil",
              condition: "near_mint",
              language: "en",
              quantity: 1,
              printingId: "33333333-3333-4333-8333-333333333333",
            },
          ],
  };
}

function breakdownBody(
  color: "blue" | "red" | "green" | "none" = "blue",
  quantity = 2,
  weekChange: string | null = "1.25",
) {
  const bucket = color === "none" ? none : { quantity, value: `${(quantity * 1.1).toFixed(2)}` };
  return {
    state: "available" as const,
    color: {
      white: none,
      blue: color === "blue" ? bucket : none,
      black: none,
      red: color === "red" ? bucket : none,
      green: color === "green" ? bucket : none,
      multicolor: none,
      colorless: none,
      other: none,
    },
    type: {
      creature: color === "none" ? none : bucket,
      instant: none,
      sorcery: none,
      artifact: none,
      enchantment: none,
      planeswalker: none,
      land: none,
      other: none,
    },
    rarity: {
      mythic: none,
      rare: color === "none" ? none : bucket,
      uncommon: none,
      common: none,
      other: none,
    },
    weekChange,
    registeredDecks: [],
  };
}

describe("binder breakdown", () => {
  let container: HTMLDivElement;
  let root: Root;
  let detailFor: (collectionId: string) => ReturnType<typeof detail>;
  let breakdownFor: (collectionId: string) => unknown;
  let breakdownRequests: string[];

  beforeEach(() => {
    localStorage.clear();
    detailFor = (collectionId) => detail(collectionId, collectionId === ALPHA ? 12_051 : 9);
    breakdownFor = () => breakdownBody("blue", 2);
    breakdownRequests = [];
    api.readApiJson.mockReset();
    api.readApiCsv.mockReset();
    api.writeApiJson.mockReset();
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/collection/named/overview-breakdown")) {
        const url = new URL(path, "http://127.0.0.1");
        const collectionId = url.searchParams.get("collectionId") ?? "";
        breakdownRequests.push(collectionId);
        return breakdownFor(collectionId);
      }
      if (path.startsWith("/api/price-history/collection")) return { currency: "USD", points: [] };
      const url = new URL(path, "http://127.0.0.1");
      const match = url.pathname.match(/\/collections\/([^/]+)$/);
      return detailFor(match?.[1] ?? ALPHA);
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const screen = (collectionId = ALPHA, reload = 0) => (
    <CollectionScreen
      writeToken="token"
      serviceAvailable
      browserOnline
      collectionReloadSignal={reload}
      scope={{ kind: "named", collectionId }}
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
  const actions = () => container.querySelector<HTMLElement>(".collection-binder-header-actions")!;
  const breakdownButton = () =>
    [...actions().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Breakdown")!;
  const panel = () => container.querySelector<HTMLElement>("section.collection-binder-breakdown")!;
  const group = (label: string) => panel().querySelector(`section[aria-label="${label}"]`)?.textContent ?? "";
  const click = (element: HTMLElement) => act(async () => element.click());

  it("shows the count, Breakdown and three dots in order, opens, keeps focus and closes again", async () => {
    await act(async () => root.render(screen()));
    await flush();
    const header = actions();
    expect([...header.children].map((child) => child.className)).toEqual([
      "collection-binder-count",
      "secondary-button",
      "binder-box-menu",
    ]);
    expect(header.children[0]!.textContent).toBe("12,051 cards");
    const button = breakdownButton();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.getAttribute("aria-controls")).toBe(panel().id);
    expect(breakdownRequests).toEqual([]);
    expect(panel().hidden).toBe(true);

    button.focus();
    expect(document.activeElement).toBe(button);
    await click(button);
    await flush();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(panel().hidden).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(breakdownRequests).toEqual([ALPHA]);
    expect(group("Color")).toContain("Blue2");
    expect(group("Type")).toContain("Creatures2");
    expect(group("Rarity")).toContain("Rare2");
    expect(panel().textContent).toContain("+$1.25 this week");

    await click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(panel().hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("formats a one-card binder count as singular", async () => {
    detailFor = (collectionId) => detail(collectionId, 1);
    await act(async () => root.render(screen()));
    await flush();
    expect(container.querySelector(".collection-binder-count")?.textContent).toBe("1 card");
  });

  it("shows the overview loading look and error text with Retry while the binder list stays", async () => {
    let release: (() => void) | null = null;
    let failFirst = true;
    const base = api.readApiJson.getMockImplementation()!;
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/collection/named/overview-breakdown") && failFirst) {
        failFirst = false;
        breakdownRequests.push(new URL(path, "http://127.0.0.1").searchParams.get("collectionId") ?? "");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new Error("Server error");
      }
      return base(path);
    });
    await act(async () => root.render(screen()));
    await flush();
    await click(breakdownButton());
    expect(panel().querySelector("[role='status']")?.textContent).toBe("Loading breakdown…");
    expect(container.textContent).toContain("Fixture Card Alpha");
    await act(async () => {
      release?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(panel().querySelector("[role='alert']")?.textContent).toContain("The breakdown could not be loaded.");
    expect(container.textContent).toContain("Fixture Card Alpha");
    expect(panel().textContent).not.toContain("Blue");
    await click(panel().querySelector<HTMLButtonElement>("button")!);
    await flush();
    expect(panel().querySelector("[role='alert']")).toBeNull();
    expect(group("Color")).toContain("Blue2");
    expect(container.textContent).toContain("Fixture Card Alpha");
  });

  it("hides money, the week change and By value when Hide values is set", async () => {
    saveCollectionDisplayPreferences({ hideOverviewValues: true });
    await act(async () => root.render(screen()));
    await flush();
    await click(breakdownButton());
    await flush();
    expect(panel().textContent).not.toContain("$");
    expect(panel().textContent).not.toContain("this week");
    expect([...panel().querySelectorAll("button")].some((button) => button.textContent === "By value")).toBe(false);
    expect(group("Color")).toContain("Blue2");
  });

  it("shows 0 cards and an empty breakdown without an error for an empty binder", async () => {
    detailFor = (collectionId) => detail(collectionId, 0);
    breakdownFor = () => breakdownBody("none", 0, null);
    await act(async () => root.render(screen()));
    await flush();
    expect(container.querySelector(".collection-binder-count")?.textContent).toBe("0 cards");
    expect(container.textContent).toContain("This binder is empty.");
    await click(breakdownButton());
    await flush();
    expect(panel().querySelector("[role='alert']")).toBeNull();
    expect(group("Color")).toContain("Blue0");
    expect(panel().textContent).not.toContain("this week");
  });

  it("re-reads when contents change while open and never shows an old binder's numbers", async () => {
    await act(async () => root.render(screen()));
    await flush();
    await click(breakdownButton());
    await flush();
    expect(breakdownRequests).toEqual([ALPHA]);
    expect(group("Color")).toContain("Blue2");

    detailFor = (collectionId) => detail(collectionId, 7, `${collectionId}-snapshot-2`);
    breakdownFor = () => breakdownBody("red", 4);
    await act(async () => root.render(screen(ALPHA, 1)));
    await flush();
    expect(breakdownRequests).toEqual([ALPHA, ALPHA]);
    expect(group("Color")).toContain("Red4");
    expect(panel().textContent).not.toContain("Blue2");

    breakdownFor = () => breakdownBody("green", 9);
    await act(async () => root.render(screen(BRAVO)));
    await flush();
    expect(panel().hidden).toBe(true);
    expect(breakdownButton().getAttribute("aria-expanded")).toBe("false");
    expect(panel().textContent).not.toContain("Red4");
    await click(breakdownButton());
    await flush();
    expect(breakdownRequests).toEqual([ALPHA, ALPHA, BRAVO]);
    expect(group("Color")).toContain("Green9");
    expect(panel().textContent).not.toContain("Red4");
  });
});
