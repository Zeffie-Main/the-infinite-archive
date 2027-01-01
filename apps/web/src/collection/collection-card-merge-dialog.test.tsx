// @vitest-environment happy-dom
import type { NamedCollectionLotMergePreview } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionCardMergeDialog } from "./collection-card-merge-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const collectionId = "11111111-1111-4111-8111-111111111111";
const preview: NamedCollectionLotMergePreview = {
  collectionId,
  displayName: "Alpha",
  review: {
    expectedActiveSnapshotId:
      "22222222-2222-4222-8222-222222222222" as NamedCollectionLotMergePreview["review"]["expectedActiveSnapshotId"],
    expectedGroupsHash: "a".repeat(64),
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
  groups: [
    {
      groupId: "c".repeat(32),
      lotCount: 2,
      quantity: 4,
      displayName: "Sol Ring",
      printingId:
        "33333333-3333-4333-8333-333333333333" as NamedCollectionLotMergePreview["groups"][number]["printingId"],
      finish: "foil",
      condition: "near_mint",
      language: "ja",
      purchasePriceAmount: "12.5",
      purchasePriceCurrency: "USD",
      acquiredAt: "2026-11-01T10:00:00.000Z",
      mergedProxyState: "false",
    },
  ],
};
const result = {
  collectionId,
  snapshotId: "44444444-4444-4444-8444-444444444444",
  mergedGroups: 1,
  mergedCopies: 4,
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn<(url: string, options?: RequestInit) => Promise<Response>>>;
const onClose = vi.fn();
const onRefresh = vi.fn();
const onPendingChange = vi.fn();
const onMerged = vi.fn();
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

async function open(reply: Response = json(preview), trigger: HTMLElement | null = null) {
  fetchMock.mockResolvedValueOnce(reply);
  await act(async () => {
    root.render(
      <CollectionCardMergeDialog
        target={{ collectionId, displayName: "Alpha", trigger }}
        writeToken="current-token"
        onClose={onClose}
        onRefresh={onRefresh}
        onPendingChange={onPendingChange}
        onMerged={onMerged}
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

function previewCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/merge-cards/preview")).length;
}

describe("reviewed duplicate card merge", () => {
  it("confirms once with entry and card counts and echoes the unchanged review", async () => {
    await open();
    expect(container.querySelector("dialog")?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(container.textContent).toContain("Merge cards");
    expect(container.textContent).toContain(
      "This operation will merge eligible cards in “Alpha” that have the same properties. Copies with different purchase prices merge at their average price and keep the earliest acquisition date. Groups whose average price cannot be stored exactly stay separate. Misprinted, altered or signed copies are never merged.",
    );
    expect(container.textContent).toContain("2 entries become 1 entry; 4 cards stay 4 cards.");
    expect(container.textContent).not.toContain("33333333-3333-4333-8333-333333333333");
    expect(document.activeElement).toBe(button("Cancel"));
    expect(onMerged).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(json(result));
    await act(async () => {
      const confirm = button("OK");
      confirm.click();
      confirm.click();
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/collection/named/collections/${collectionId}/merge-cards/preview`,
      `/api/collection/named/collections/${collectionId}/merge-cards/apply`,
    ]);
    const apply = fetchMock.mock.calls[1]?.[1];
    expect(apply?.method).toBe("POST");
    expect(new Headers(apply?.headers).get("x-mtg-tool-write-token")).toBe("current-token");
    expect(JSON.parse(String(apply?.body))).toEqual(preview.review);
    expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
    expect(onMerged).toHaveBeenCalledExactlyOnceWith(result);
  });

  it("shows an empty state with no OK when the preview has no eligible groups", async () => {
    await open(json({ ...preview, groups: [] }));
    expect(container.textContent).toContain(
      "No eligible cards in “Alpha” can be merged. Groups whose average price cannot be stored exactly stay separate.",
    );
    expect([...container.querySelectorAll("button")].map((element) => element.textContent)).toEqual(["Cancel"]);
    expect(onMerged).not.toHaveBeenCalled();
  });

  it.each([
    ["named-collection-lot-merge-stale", 409, "Review the merge again"],
    [undefined, 409, "Review the merge again"],
  ])("requires a fresh preview after a %s refusal and never resubmits", async (code, status, message) => {
    await open();
    fetchMock.mockResolvedValueOnce(json({ error: "The binder changed", ...(code ? { code } : {}) }, status));
    await act(async () => button("OK").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(onMerged).not.toHaveBeenCalled();
    expect(container.querySelector("button")?.textContent).toBe("Cancel");
    expect(previewCalls()).toBe(1);
    const posts = fetchMock.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(posts).toHaveLength(1);

    fetchMock.mockResolvedValueOnce(json(preview));
    await act(async () => button("Review again").click());
    expect(previewCalls()).toBe(2);
    expect(button("OK")).toBeTruthy();
  });

  it("explains that an older store needs an update and offers no retry", async () => {
    await open();
    fetchMock.mockResolvedValueOnce(
      json({ error: "Upgrade required", code: "named-collection-upgrade-required" }, 409),
    );
    await act(async () => button("OK").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("needs an update");
    expect([...container.querySelectorAll("button")].map((element) => element.textContent)).toEqual(["Cancel"]);
    expect(previewCalls()).toBe(1);
    expect(onMerged).not.toHaveBeenCalled();
  });

  it("reports a preview failure and hands refresh to the caller", async () => {
    await open(json({ error: "Unavailable" }, 503));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded");
    await act(async () => button("Refresh collections").click());
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onMerged).not.toHaveBeenCalled();
  });

  it("keeps an unmatched apply result unpublished", async () => {
    await open();
    fetchMock.mockResolvedValueOnce(json({ ...result, mergedCopies: 3 }));
    await act(async () => button("OK").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be confirmed");
    expect(onMerged).not.toHaveBeenCalled();
  });

  it("contains Tab focus and restores the opener after Cancel", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open merge cards";
    document.body.append(trigger);
    trigger.focus();
    await open(json(preview), trigger);
    const cancel = button("Cancel");
    const confirm = button("OK");
    expect(document.activeElement).toBe(cancel);
    confirm.focus();
    await act(async () => {
      confirm.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(document.activeElement).toBe(cancel);
    await act(async () => cancel.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
