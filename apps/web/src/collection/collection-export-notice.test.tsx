// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPORT_TOAST_TIMEOUT_MS } from "./collection-export-download.js";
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

function detail(collectionId: string) {
  return {
    collectionId,
    displayName: "Alpha",
    kind: "import",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${collectionId}-snapshot`,
    previousSnapshotId: null,
    totalLots: 1,
    totalQuantity: 1,
    matchingLots: 1,
    matchingQuantity: 1,
    currentValue: { state: "unknown", reason: "unpriced", pricedLots: 0, pricedQuantity: 0 },
    offset: 0,
    limit: 60,
    items: [
      {
        lotId: `${collectionId}-lot`,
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

function screen(active: boolean) {
  return (
    <CollectionScreen
      writeToken="token"
      serviceAvailable
      browserOnline
      collectionReloadSignal={0}
      scope={{ kind: "named", collectionId: ALPHA }}
      active={active}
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

describe("binder export success", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    api.readApiJson.mockReset();
    api.readApiCsv.mockReset();
    api.writeApiJson.mockReset();
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path.includes("/lifecycle")) {
        return { collectionId: ALPHA, displayName: "Alpha", activeSnapshotId: `${ALPHA}-snapshot` };
      }
      return detail(ALPHA);
    });
    api.readApiCsv.mockResolvedValue(new Response("Name\r\nFixture Card\r\n", { status: 200 }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

  it("shows a successful export in the timed bottom-right toast, not inline", async () => {
    await act(async () => root.render(screen(true)));
    await flush();

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Alpha options"]');
    await act(async () => trigger?.click());
    await flush();

    vi.useFakeTimers();
    const exportButton = [...container.querySelectorAll<HTMLButtonElement>(".binder-box-menu__panel button")].find(
      (candidate) => candidate.textContent?.trim() === "Export",
    );
    await act(async () => exportButton?.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const toast = container.querySelector<HTMLElement>(".deck-message");
    expect(toast?.getAttribute("role")).toBe("status");
    expect(toast?.textContent).toContain("Downloaded Alpha CSV.");
    expect(container.querySelector(".collection-notice")).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXPORT_TOAST_TIMEOUT_MS);
    });
    expect(container.querySelector(".deck-message")).toBeNull();
  });

  it("clears the success toast when this binder screen hides", async () => {
    await act(async () => root.render(screen(true)));
    await flush();

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Alpha options"]');
    await act(async () => trigger?.click());
    await flush();
    const exportButton = [...container.querySelectorAll<HTMLButtonElement>(".binder-box-menu__panel button")].find(
      (candidate) => candidate.textContent?.trim() === "Export",
    );
    await act(async () => exportButton?.click());
    await flush();
    expect(container.querySelector(".deck-message")).not.toBeNull();

    await act(async () => root.render(screen(false)));
    expect(container.querySelector(".deck-message")).toBeNull();
  });
});
