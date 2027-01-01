// @vitest-environment happy-dom
import type {
  NamedCollectionLotPriceResetMode,
  NamedCollectionLotPriceResetPreview,
  NamedCollectionLotPriceResetResponse,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionPriceResetDialog } from "./collection-price-reset-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const collectionId = "11111111-1111-4111-8111-111111111111";
const makePreview = (
  mode: NamedCollectionLotPriceResetMode,
  overrides: Partial<NamedCollectionLotPriceResetPreview> = {},
): NamedCollectionLotPriceResetPreview => ({
  mode,
  review: {
    mode,
    expectedActiveSnapshotId:
      "22222222-2222-4222-8222-222222222222" as NamedCollectionLotPriceResetPreview["review"]["expectedActiveSnapshotId"],
    expectedReviewHash: "a".repeat(64),
    expectedCatalogReview: {
      version: 1,
      storeId: "store",
      generationId: "generation",
      dependencySetId: "b".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "0",
      sourceSnapshotId: "catalog-head",
    },
  },
  changedCopies: 4,
  changedLots: 2,
  alreadySameCopies: 1,
  withoutPriceCopies: 2,
  totalBefore: "12.34",
  totalAfter: "20.50",
  ...overrides,
});
const todayPreview = makePreview("today");
const clearPreview = makePreview("clear", {
  changedCopies: 7,
  changedLots: 5,
  alreadySameCopies: 3,
  withoutPriceCopies: 0,
  totalBefore: "12.34",
  totalAfter: "0",
});
const result: NamedCollectionLotPriceResetResponse = {
  collectionId,
  snapshotId: "44444444-4444-4444-8444-444444444444" as NamedCollectionLotPriceResetResponse["snapshotId"],
  changedLots: 2,
  changedCopies: 4,
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn<(url: string, options?: RequestInit) => Promise<Response>>>;
const onClose = vi.fn();
const onRefresh = vi.fn();
const onPendingChange = vi.fn();
const onReset = vi.fn();
const json = (value: unknown, status = 200) => Response.json(value, { status });

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  onClose.mockImplementation(() => root.render(null));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function open(reply: Response | Promise<Response> = json(todayPreview), trigger: HTMLElement | null = null) {
  fetchMock.mockReturnValueOnce(Promise.resolve(reply));
  await act(async () => {
    root.render(
      <CollectionPriceResetDialog
        target={{ collectionId, displayName: "Alpha", trigger }}
        writeToken="current-token"
        onClose={onClose}
        onRefresh={onRefresh}
        onPendingChange={onPendingChange}
        onReset={onReset}
      />,
    );
  });
}

function button(text: string) {
  const element = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === text || candidate.getAttribute("aria-label") === text,
  );
  if (!element) throw new Error(`Missing button: ${text}`);
  return element;
}

function radio(value: NamedCollectionLotPriceResetMode) {
  return container.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
}

function previewCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/reset-prices/preview"));
}

function applyCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/reset-prices/apply"));
}

describe("reviewed paid price reset", () => {
  it("shows the today preview, applies once and exposes the result notice", async () => {
    await open();
    expect(container.querySelector("dialog")?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(container.textContent).toContain("Reset paid prices");
    expect(container.textContent).toContain(
      "Changes what you paid for the cards in “Alpha”. The cards themselves stay as they are.",
    );
    expect(container.textContent).toContain("Use today's price");
    expect(container.textContent).toContain("Scryfall's daily price for that printing and finish.");
    expect(container.textContent).toContain("Leave the paid price empty");
    expect(radio("today").checked).toBe(true);
    expect(radio("clear").checked).toBe(false);
    expect(container.textContent).toContain("4 copies will change.");
    expect(container.textContent).toContain("2 copies have no known price today and stay as they are.");
    expect(container.textContent).toContain("1 copy already matches.");
    expect(container.textContent).toContain("Paid in total: $12.34 → $20.50");
    expect(container.textContent).not.toContain("33333333-3333-4333-8333-333333333333");
    expect(document.activeElement).toBe(button("Cancel"));
    expect(onReset).not.toHaveBeenCalled();
    expect(previewCalls()).toHaveLength(1);
    const previewCall = previewCalls()[0]!;
    expect(previewCall[0]).toBe(`/api/collection/named/collections/${collectionId}/reset-prices/preview`);
    expect(previewCall[1]?.method).toBe("POST");
    expect(new Headers(previewCall[1]?.headers).get("x-mtg-tool-write-token")).toBe("current-token");
    expect(JSON.parse(String(previewCall[1]?.body))).toEqual({ mode: "today" });

    fetchMock.mockResolvedValueOnce(json(result));
    await act(async () => {
      const confirm = button("Reset prices");
      confirm.click();
      confirm.click();
    });
    expect(applyCalls()).toHaveLength(1);
    const applyCall = applyCalls()[0]!;
    expect(applyCall[0]).toBe(`/api/collection/named/collections/${collectionId}/reset-prices/apply`);
    const apply = applyCall[1]!;
    expect(apply.method).toBe("POST");
    expect(new Headers(apply.headers).get("x-mtg-tool-write-token")).toBe("current-token");
    expect(JSON.parse(String(apply.body))).toEqual(todayPreview.review);
    expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
    expect(onReset).toHaveBeenCalledExactlyOnceWith(result);
    expect(container.textContent).toContain("Reset the paid price of 4 copies.");
  });

  it("switches to clear mode, reloads its preview and formats clear totals", async () => {
    await open();
    fetchMock.mockResolvedValueOnce(json(clearPreview));
    await act(async () => {
      radio("clear").click();
    });
    expect(previewCalls()).toHaveLength(2);
    const clearCall = previewCalls()[1]!;
    expect(JSON.parse(String(clearCall[1]?.body))).toEqual({ mode: "clear" });
    expect(radio("clear").checked).toBe(true);
    expect(container.textContent).toContain("7 copies will change.");
    expect(container.textContent).not.toContain("have no known price today");
    expect(container.textContent).toContain("3 copies already match.");
    expect(container.textContent).toContain("Paid in total: $12.34 → nothing");
    fetchMock.mockResolvedValueOnce(json({ ...result, changedCopies: 7, changedLots: 5 }));
    await act(async () => button("Reset prices").click());
    expect(JSON.parse(String(applyCalls()[0]?.[1]?.body))).toEqual(clearPreview.review);
    expect(container.textContent).toContain("Reset the paid price of 7 copies.");
  });

  it("ignores a late preview answer for the other mode", async () => {
    let resolveToday!: (value: Response) => void;
    const todayReply = new Promise<Response>((resolve) => {
      resolveToday = resolve;
    });
    await open(todayReply);
    let resolveClear!: (value: Response) => void;
    const clearReply = new Promise<Response>((resolve) => {
      resolveClear = resolve;
    });
    fetchMock.mockReturnValueOnce(clearReply);
    await act(async () => {
      radio("clear").click();
    });
    await act(async () => {
      resolveClear(json(clearPreview));
    });
    await act(async () => {
      resolveToday(json(todayPreview));
    });
    expect(radio("clear").checked).toBe(true);
    expect(container.textContent).toContain("7 copies will change.");
    expect(container.textContent).not.toContain("4 copies will change.");
  });

  it("shows singular counts and disables the main button when nothing changes", async () => {
    await open(
      json(
        makePreview("today", {
          changedCopies: 1,
          changedLots: 1,
          alreadySameCopies: 1,
          withoutPriceCopies: 1,
        }),
      ),
    );
    expect(container.textContent).toContain("1 copy will change.");
    expect(container.textContent).toContain("1 copy has no known price today and stays as it is.");
    expect(container.textContent).toContain("1 copy already matches.");

    await act(async () => root.render(null));
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await open(
      json(
        makePreview("today", {
          changedCopies: 0,
          changedLots: 0,
          alreadySameCopies: 4,
          withoutPriceCopies: 0,
          totalAfter: "12.34",
        }),
      ),
    );
    expect(container.textContent).toContain("Nothing to change.");
    expect((button("Reset prices") as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    [409, { error: "Upgrade required", code: "named-collection-upgrade-required" }, "needs an update"],
    [409, { error: "The binder changed" }, "Review the reset again"],
  ])("shows apply error text for a %s refusal", async (status, payload, expected) => {
    await open();
    fetchMock.mockResolvedValueOnce(json(payload, status));
    await act(async () => button("Reset prices").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(expected);
    expect(onReset).not.toHaveBeenCalled();
  });

  it("reports a preview failure and hands refresh to the caller", async () => {
    await open(json({ error: "Unavailable" }, 503));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded");
    await act(async () => button("Refresh collections").click());
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onReset).not.toHaveBeenCalled();
  });

  it("keeps an unmatched apply result unpublished", async () => {
    await open();
    fetchMock.mockResolvedValueOnce(json({ ...result, changedCopies: 3 }));
    await act(async () => button("Reset prices").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be confirmed");
    expect(onReset).not.toHaveBeenCalled();
  });

  it("contains Tab focus and restores the opener after Cancel", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open reset prices";
    document.body.append(trigger);
    trigger.focus();
    await open(json(todayPreview), trigger);
    const cancel = button("Cancel");
    const confirm = button("Reset prices");
    expect(document.activeElement).toBe(cancel);
    confirm.focus();
    await act(async () => {
      confirm.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(document.activeElement).toBe(radio("today"));
    await act(async () => cancel.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
