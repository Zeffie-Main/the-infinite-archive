// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import type { Variant } from "../shared/types.js";
import { loadDeckPreviewBatch, scheduleDeckPreviewWarmup } from "./use-deck-hover-preview.js";

const BASE_URL = "http://127.0.0.1:4310";
const unknownPrintingId = "20000000-0000-4000-8000-0000000000ff";
const printingIds = Array.from(
  { length: 27 },
  (_, index) => `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
);

function variant(printingId: string) {
  return {
    printingId,
    textFaces: [
      {
        faceIndex: 0,
        oracleText: { state: "unknown", reason: "unresolved" },
        printedText: { state: "unknown", reason: "unresolved" },
        flavorText: { state: "unknown", reason: "unresolved" },
        oracleSource: { state: "unknown", reason: "not-in-source" },
        printingSource: { state: "unknown", reason: "unresolved" },
      },
    ],
  };
}

function batchBody(ids: string[]) {
  return {
    printings: ids.map((printingId) => ({
      printingId,
      result:
        printingId === unknownPrintingId
          ? { state: "unresolved", resolution: { state: "unresolved", reason: "printing-id-not-found" } }
          : { state: "resolved", variants: [variant(printingId)] },
    })),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("loads unique printings in idle batches of at most 25 and fills the hover cache", async () => {
  const requested: string[][] = [];
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => callback());
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, BASE_URL);
    const ids = (url.searchParams.get("printingIds") ?? "").split(",");
    requested.push(ids);
    return new Response(JSON.stringify(batchBody(ids)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const cache = new Map<string, Variant[]>();
  const published: number[] = [];
  const loaded = await loadDeckPreviewBatch(printingIds, cache, undefined, () => published.push(cache.size));

  expect(requested.map((ids) => ids.length)).toEqual([25, 2]);
  expect(requested[0]?.slice(0, 2)).toEqual(printingIds.slice(0, 2));
  expect(cache.size).toBe(27);
  expect(loaded).toHaveLength(27);
  expect(published).toEqual([25, 27]);

  // An unknown item is reported per item and leaves the hover fallback intact.
  const withUnknown = [...printingIds.slice(0, 1), unknownPrintingId];
  const emptyCache = new Map<string, Variant[]>();
  await loadDeckPreviewBatch(withUnknown, emptyCache);
  expect(emptyCache.size).toBe(1);
  expect(emptyCache.has(unknownPrintingId)).toBe(false);
});

test("waits for two animation frames and an idle slot before warming", () => {
  const frames: Array<() => void> = [];
  const idles: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idles.push(callback);
    return idles.length;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);

  const run = vi.fn();
  scheduleDeckPreviewWarmup(run);
  expect(run).not.toHaveBeenCalled();

  frames.shift()?.();
  expect(run).not.toHaveBeenCalled();
  frames.shift()?.();
  expect(idles).toHaveLength(1);
  expect(run).not.toHaveBeenCalled();

  idles.shift()?.();
  expect(run).toHaveBeenCalledOnce();
});

test("cancelling before the idle slot never warms previews", () => {
  const frames: Array<() => void> = [];
  const idles: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idles.push(callback);
    return idles.length;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);

  const run = vi.fn();
  const cancel = scheduleDeckPreviewWarmup(run);
  frames.shift()?.();
  frames.shift()?.();
  cancel();
  idles.shift()?.();
  expect(run).not.toHaveBeenCalled();
});

test("falls back to a short timeout when idle scheduling is unavailable", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", undefined);

  const run = vi.fn();
  scheduleDeckPreviewWarmup(run);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledOnce();
});
