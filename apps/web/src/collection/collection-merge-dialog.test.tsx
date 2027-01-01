// @vitest-environment happy-dom
import type { NamedCollectionMergeRequest } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionMergeDialog } from "./collection-merge-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sourceId = "11111111-1111-4111-8111-111111111111";
const destinationId = "22222222-2222-4222-8222-222222222222";
const source = binder(sourceId, "Source", 2);
const destination = binder(destinationId, "Destination", 0);
const review: NamedCollectionMergeRequest = {
  sourceId,
  destinationId,
  sourceDisplayName: "Reviewed source",
  destinationDisplayName: "Reviewed destination",
  sourceActiveSnapshotId: "source-head",
  destinationActiveSnapshotId: "destination-head",
  sourceLotCount: 1,
  sourceCopyCount: 2,
  destinationCopyCount: 0,
  expectedCatalogReview: {
    version: 1,
    storeId: "store",
    generationId: "generation",
    dependencySetId: "c".repeat(64),
    activationSequence: "1",
    referenceEpoch: "2",
    gateRevision: "0",
    sourceSnapshotId: "catalog-head",
  },
};
const result = {
  sourceId,
  destinationId,
  destinationSnapshotId: "new-head",
  movedLots: 1,
  movedCopies: 2,
  timestamp: "2026-11-29T00:00:00.000Z",
};

function binder(collectionId: string, displayName: string, totalQuantity: number) {
  return {
    collectionId,
    displayName,
    kind: "manual",
    accentColor: null,
    coverImage: null,
    activeSnapshotId: `${collectionId}-head`,
    totalLots: totalQuantity > 0 ? 1 : 0,
    totalQuantity,
    currentValue: { state: "unknown", reason: "No prices", pricedLots: 0, pricedQuantity: 0 },
  };
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn<(url: string, options?: RequestInit) => Promise<Response>>>;
const onMerged = vi.fn();
const onRefresh = vi.fn();
const onPendingChange = vi.fn();
const json = (value: unknown, status = 200) => Response.json(value, { status });

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function open(binders = [source, destination]) {
  fetchMock.mockResolvedValueOnce(json({ state: "available", collections: binders }));
  await act(async () => {
    root.render(
      <CollectionMergeDialog
        target={{ collectionId: sourceId, displayName: "Source", trigger: null }}
        writeToken="current-token"
        onClose={() => root.render(null)}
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

async function choose(preview = json(review)) {
  fetchMock.mockResolvedValueOnce(preview);
  await act(async () => button("Destination, 0 cards").click());
}

describe("reviewed binder merge", () => {
  it("echoes the full review with the guard token and only publishes a matching result once", async () => {
    await open();
    await choose();
    expect(container.textContent).toContain("Merge “Reviewed source” into “Reviewed destination”?");
    expect(container.textContent).toContain("Move 2 cards.");
    expect(onMerged).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json(result));
    await act(async () => {
      const confirm = button("Merge");
      confirm.click();
      confirm.click();
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/collection/named/collections",
      `/api/collection/named/merge/preview?sourceId=${sourceId}&destinationId=${destinationId}`,
      "/api/collection/named/merge/apply",
    ]);
    const apply = fetchMock.mock.calls[2]?.[1];
    expect(apply?.method).toBe("POST");
    expect(new Headers(apply?.headers).get("x-mtg-tool-write-token")).toBe("current-token");
    expect(JSON.parse(String(apply?.body))).toEqual(review);
    expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
    expect(onMerged).toHaveBeenCalledExactlyOnceWith(result);
  });

  it("aborts a pending preview on Cancel and discards its late response", async () => {
    await open();
    let finishPreview: ((value: Response) => void) | undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPreview = resolve;
        }),
    );
    await act(async () => button("Destination, 0 cards").click());
    const signal = fetchMock.mock.calls[1]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => button("Cancel").click());
    expect(signal?.aborted).toBe(true);
    await act(async () => finishPreview?.(json(review)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector("dialog")).toBeNull();
    expect(onMerged).not.toHaveBeenCalled();
  });

  it.each([
    [409, { code: "named-collection-merge-counts-stale" }, "Refresh collections and review the merge again"],
    [200, { ...result, movedCopies: 1 }, "Refresh collections to check its result"],
  ])("keeps the review unpublished when apply returns %s and cannot be acknowledged", async (status, reply, hint) => {
    await open();
    await choose();
    fetchMock.mockResolvedValueOnce(json(reply, status));
    await act(async () => button("Merge").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(hint);
    expect(onMerged).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    await act(async () => button("Refresh collections").click());
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it.each([
    [[{ ...source, totalQuantity: 0 }, destination], "This binder is empty"],
    [[source], "There are no other binders"],
  ])("refuses to offer a merge when the current binder list has no valid pair", async (binders, message) => {
    await open(binders);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports a preview failure before exposing the confirmation", async () => {
    await open();
    await choose(json({ error: "Unavailable" }, 503));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The merge preview could not be loaded");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
