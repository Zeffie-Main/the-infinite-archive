// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function detail(active: boolean) {
  return {
    collectionId: ALPHA,
    displayName: "Alpha",
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${ALPHA}-snapshot`,
    previousSnapshotId: null,
    totalLots: 1000,
    totalQuantity: 1234,
    matchingLots: 1,
    matchingQuantity: active ? 56 : 1234,
    currentValue: { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
    offset: 0,
    limit: 60,
    items: [
      {
        lotId: `${ALPHA}-lot`,
        cardName: "Fixture Card",
        setCode: "tst",
        setName: "Test Fixture Set",
        collectorNumber: "001",
        finish: "nonfoil",
        condition: "near-mint",
        language: "en",
        quantity: 1,
        printingId: "33333333-3333-4333-8333-333333333333",
      },
    ],
  };
}

function screen() {
  return (
    <CollectionScreen
      writeToken="token"
      serviceAvailable
      browserOnline
      collectionReloadSignal={0}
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

describe("open binder search bar", () => {
  let container: HTMLDivElement;
  let root: Root;
  let activeReads: boolean[];

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const bar = () => container.querySelector<HTMLElement>(".collection-search-panel")!;
  const summary = () => container.querySelector<HTMLElement>(".current-collection .directory-summary")!;
  const buttonNamed = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
    );
  const click = async (name: string) => {
    const target = buttonNamed(name);
    if (!target) throw new Error(`no button ${name}`);
    await act(async () => target.click());
    await flush();
  };
  const pressEnter = async () => {
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flush();
  };

  beforeEach(() => {
    activeReads = [];
    api.readApiJson.mockReset();
    api.readApiCsv.mockReset();
    api.writeApiJson.mockReset();
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path.includes("/lifecycle")) {
        return { collectionId: ALPHA, displayName: "Alpha", activeSnapshotId: `${ALPHA}-snapshot` };
      }
      const url = new URL(path, "http://127.0.0.1");
      const active = Boolean(url.searchParams.get("q") || url.searchParams.get("filters"));
      activeReads.push(active);
      return detail(active);
    });
    api.readApiCsv.mockResolvedValue(new Response("Name\r\nFixture Card\r\n", { status: 200 }));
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

  it("shows the Filters count in the bar, active filter chips and the copies count only while narrowed", async () => {
    await act(async () => root.render(screen()));
    await flush();

    const barElement = bar();
    expect(barElement).not.toBeNull();
    expect(barElement.querySelector(".cards-search-row")).not.toBeNull();
    expect(barElement.querySelector(".search-filters-button")).not.toBeNull();
    expect(barElement.querySelector(".search-filters-count")).toBeNull();
    expect(summary().querySelector(".directory-count")).toBeNull();
    expect(container.querySelector(".collection-binder-count")?.textContent).toBe("1,234 cards");
    expect(container.textContent).not.toContain("rows shown");
    expect(container.textContent).not.toContain("matching rows");

    await click("Filters");
    const dialog = container.querySelector<HTMLElement>(".filter-overlay")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector("h2")?.textContent).toBe("Filter this binder");
    await act(async () => {
      [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Foil")!.click();
    });
    await flush();
    expect(barElement.querySelector(".search-filters-count")?.textContent).toBe("1");
    expect(summary().querySelector(".directory-count")?.textContent).toBe("56 of 1,234 cards");
    expect(
      [...summary().querySelectorAll<HTMLButtonElement>(".search-chip button")].map((item) =>
        item.getAttribute("aria-label"),
      ),
    ).toEqual(["Remove Foil"]);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Close filters"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close filters"]')!.click();
    });
    await flush();
    expect(barElement.querySelector(".search-filters-count")?.textContent).toBe("1");

    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Fixture");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    await pressEnter();
    expect(summary().querySelector(".directory-count")?.textContent).toBe("56 of 1,234 cards");
    await click("Remove Foil");
    expect(barElement.querySelector(".search-filters-count")).toBeNull();
    expect(summary().querySelector(".directory-count")?.textContent).toBe("56 of 1,234 cards");
    await click("Clear collection search");
    await flush();
    expect(summary().querySelector(".directory-count")).toBeNull();
    expect(activeReads).toContain(true);
    expect(activeReads.at(-1)).toBe(false);
  });

  it("keeps Export out of the bar and still offers it in the binder menu", async () => {
    await act(async () => root.render(screen()));
    await flush();
    expect(bar().querySelector('[aria-label="Export collection"]')).toBeNull();
    expect(bar().querySelector(".collection-export-action")).toBeNull();
    const menuTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Alpha options"]')!;
    expect(menuTrigger).not.toBeNull();
    await act(async () => menuTrigger.click());
    await flush();
    const menu = container.querySelector<HTMLElement>(".binder-box-menu__panel")!;
    expect(menu).not.toBeNull();
    expect(
      [...menu.querySelectorAll<HTMLButtonElement>("button")].some((item) => item.textContent?.trim() === "Export"),
    ).toBe(true);
  });

  it("shows Clear all when two or more chips are active and keeps the remembered sort", async () => {
    await act(async () => root.render(screen()));
    await flush();
    await click("Filters");
    const dialog = container.querySelector<HTMLElement>(".filter-overlay")!;
    await act(async () => {
      [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Foil")!.click();
    });
    await flush();
    await act(async () => {
      [...dialog.querySelectorAll<HTMLButtonElement>("button")]
        .find((item) => item.textContent === "Near Mint")!
        .click();
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close filters"]')!.click();
    });
    await flush();
    expect(summary().querySelector(".directory-clear-filters")?.textContent).toBe("Clear all");
    const direction = container.querySelector<HTMLButtonElement>(".directory-direction")!;
    expect(direction.getAttribute("aria-label")).toBe("Sort descending");
    await act(async () => direction.click());
    await flush();
    expect(direction.getAttribute("aria-label")).toBe("Sort ascending");
    await click("Clear all");
    expect(summary().querySelector(".directory-clear-filters")).toBeNull();
    expect(summary().querySelectorAll(".search-chip")).toHaveLength(0);
  });

  it("keeps applied search terms as removable row chips instead of covering the row", async () => {
    await act(async () => root.render(screen()));
    await flush();
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "t:elf");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(container.querySelector(".search-panel-popover")).toBeNull();
    expect(summary().querySelector(".search-chips")).toBeNull();
    await pressEnter();
    expect(summary().querySelector(".directory-chip-scroll .search-chips")?.textContent).toContain("type contains elf");
    expect(container.querySelector(".search-panel-popover")).toBeNull();
    await click("Remove t:elf from the search");
    expect(search.value).toBe("");
    expect(summary().querySelector(".search-chips")).toBeNull();
  });

  it("shows an unsupported-term warning on its own toolbar line outside the chip strip", async () => {
    await act(async () => root.render(screen()));
    await flush();
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "t:elf usd>5");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    await pressEnter();
    const toolbar = container.querySelector<HTMLElement>(".current-collection .directory-toolbar")!;
    const warning = toolbar.querySelector<HTMLElement>(".search-chip-warning")!;
    expect(warning).not.toBeNull();
    expect(warning.getAttribute("role")).toBe("status");
    expect(warning.textContent).toContain("broader than you asked for");
    expect(warning.closest(".directory-chip-scroll")).toBeNull();
    expect(toolbar.lastElementChild).toBe(warning);
    expect(toolbar.querySelector(".directory-chip-scroll .search-chip-warning")).toBeNull();
  });
});
