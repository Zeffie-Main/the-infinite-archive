// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionScreen } from "./CollectionScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  readApiJson: vi.fn(),
  writeApiJson: vi.fn(),
  parseWire: vi.fn((_schema: unknown, value: unknown) => value),
}));
vi.mock("../api/client.js", () => api);

const ALPHA = "11111111-1111-4111-8111-111111111111";

function detail(matchingLots = 1, price: "known" | "missing" = "known") {
  return {
    collectionId: ALPHA,
    displayName: "Alpha",
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${ALPHA}-snapshot`,
    previousSnapshotId: null,
    totalLots: 1,
    totalQuantity: matchingLots,
    matchingLots,
    matchingQuantity: matchingLots,
    currentValue:
      price === "known"
        ? { state: "known", amount: "3.25", currency: "USD", pricedLots: 1, pricedQuantity: 1 }
        : { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
    offset: 0,
    limit: 60,
    items:
      matchingLots === 0
        ? []
        : [
            {
              lotId: `${ALPHA}-lot`,
              cardName: "Fixture Card",
              setCode: "tst",
              setName: "Test Fixture Set",
              collectorNumber: "001",
              finish: "nonfoil",
              condition: "near_mint",
              language: "en",
              quantity: 1,
              printingId: "33333333-3333-4333-8333-333333333333",
              comparisonPrice:
                price === "known"
                  ? { state: "known", amount: "3.25", currency: "USD", observedAt: "2026-09-14T00:00:00.000Z" }
                  : { state: "missing" },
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

describe("binder search empty state", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const panel = () =>
    container.querySelector(`#collection-named-${ALPHA}-title`)?.closest<HTMLElement>(".collection-page") ?? null;

  it("says No results and hides the stale empty state as soon as the search is cleared", async () => {
    let releaseClear: (() => void) | null = null;
    let clearGate: Promise<void> | null = null;
    let unresolvedReads = 0;
    api.readApiJson.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://127.0.0.1");
      const query = url.searchParams.get("q");
      if (query === "zzzzzz") return detail(0);
      if (query === null) {
        unresolvedReads += 1;
        if (unresolvedReads > 1) {
          clearGate = new Promise<void>((resolve) => {
            releaseClear = resolve;
          });
          await clearGate;
        }
      }
      return detail();
    });

    await act(async () => root.render(screen()));
    await flush();
    expect(container.textContent).toContain("Fixture Card");

    const search = panel()?.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "zzzzzz");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("No results");
    expect(container.textContent).toContain("broaden the card-name search");

    await act(async () => {
      panel()?.querySelector<HTMLButtonElement>('[aria-label="Clear collection search"]')?.click();
    });
    await flush();
    expect(container.textContent).not.toContain("No results");
    expect(releaseClear).not.toBeNull();

    await act(async () => {
      releaseClear?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Fixture Card");
    expect(container.textContent).not.toContain("No results");
  });

  it("shows a failed load Retry, an empty binder message and an unfiltered-only wording", async () => {
    let failed = false;
    api.readApiJson.mockImplementation(async (path: string) => {
      if (!failed) {
        failed = true;
        throw new Error("Binder read failed");
      }
      const url = new URL(path, "http://127.0.0.1");
      if (url.searchParams.get("q") === "zzzz") return detail(0);
      return detail(0);
    });

    await act(async () => root.render(screen()));
    await flush();
    expect(container.textContent).toContain("Could not load collection");
    const dismiss = container.querySelector<HTMLButtonElement>(".collection-notice-dismiss");
    expect(dismiss?.getAttribute("aria-label")).toBe("Dismiss collection message");
    expect(dismiss?.querySelector('.ui-icon[data-icon="close"]')).not.toBeNull();
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Retry");
    expect(retry).toBeTruthy();
    await act(async () => retry?.click());
    await flush();
    expect(container.textContent).not.toContain("Could not load collection");
    expect(container.textContent).toContain("This binder is empty.");
    expect(container.textContent).toContain("Import on the Collections overview");
    expect(container.textContent).not.toContain("Remove a filter");

    const search = panel()?.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "zzzz");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("No results");
    expect(container.textContent).toContain("Remove a filter or broaden the card-name search");
    expect(container.textContent).not.toContain("This binder is empty.");
  });

  it("shows the lot's printing, language, condition and current price", async () => {
    api.readApiJson.mockResolvedValue(detail());
    await act(async () => root.render(screen()));
    await flush();
    const text = container.textContent ?? "";
    expect(text).toContain("Test Fixture Set (TST)");
    expect(text).toContain("#001 · Regular · English · Near mint");
    expect(text).not.toContain("Printing:");
    expect(text).toContain("$3.25");
    expect(text).toContain("×1");
  });

  it("names each unknown fact in the info line", async () => {
    const base = detail();
    api.readApiJson.mockResolvedValue({
      ...base,
      items: [{ ...base.items[0]!, collectorNumber: undefined, finish: undefined, language: undefined }],
    });
    await act(async () => root.render(screen()));
    await flush();
    const text = container.textContent ?? "";
    expect(text).toContain("Number unknown · Finish unknown · Language unknown · Near mint");
    expect(text).not.toContain("Printing unknown");
  });

  it("shows Unknown, never zero, when the printing has no price", async () => {
    api.readApiJson.mockResolvedValue(detail(1, "missing"));
    await act(async () => root.render(screen()));
    await flush();
    const text = container.textContent ?? "";
    expect(text).toContain("Unknown");
    expect(text).not.toContain("$0.00");
  });
});
