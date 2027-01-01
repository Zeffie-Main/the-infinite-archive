// @vitest-environment happy-dom
import { deckEntryIdSchema, type DeckEntry, oracleIdSchema, printingIdSchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { Variant } from "../shared/types.js";
import type { DeckEntryFacts } from "./deck-facts.js";
import { resetPreloadedImages } from "./image-preload.js";
import { useDeckHoverPreview } from "./use-deck-hover-preview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_URL = "http://127.0.0.1:4310";
const printingA = printingIdSchema.parse("20000000-0000-4000-8000-000000000001");
const printingB = printingIdSchema.parse("20000000-0000-4000-8000-000000000002");
const printingC = printingIdSchema.parse("20000000-0000-4000-8000-000000000003");

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let hook: ReturnType<typeof useDeckHoverPreview>;

function entry(printingId: string, index: number): DeckEntry {
  return {
    entryId: deckEntryIdSchema.parse(`10000000-0000-4000-8000-${String(index).padStart(12, "0")}`),
    board: "mainboard",
    quantity: 1,
    name: `Card ${index}`,
    identity: {
      state: "known",
      oracleId: oracleIdSchema.parse(`30000000-0000-4000-8000-${String(index).padStart(12, "0")}`),
    },
    printing: { state: "printing", printingId: printingIdSchema.parse(printingId), finish: { state: "any" } },
  };
}

function variant(printingId: string) {
  const unknown = { state: "unknown", reason: "unresolved" };
  return {
    printingId,
    images: [],
    textFaces: [
      {
        faceIndex: 0,
        oracleText: unknown,
        printedText: unknown,
        flavorText: unknown,
        oracleSource: unknown,
        printingSource: unknown,
      },
    ],
  };
}

function flippableVariant(printingId: string) {
  const unknown = { state: "unknown", reason: "unresolved" };
  const uri = (value: string) => ({ state: "known", value });
  const face = (faceIndex: number) => ({
    faceIndex,
    status: "highres_scan",
    smallUri: uri(`/api/images/${printingId}/${faceIndex}/small`),
    normalUri: uri(`/api/images/${printingId}/${faceIndex}/normal`),
    provider: "test",
    sourceSnapshotId: "test",
  });
  const textFace = (faceIndex: number) => ({
    faceIndex,
    oracleText: unknown,
    printedText: unknown,
    flavorText: unknown,
    oracleSource: unknown,
    printingSource: unknown,
  });
  return { ...variant(printingId), images: [face(0), face(1)], textFaces: [textFace(0), textFace(1)] };
}

function addRow(entryId: string, top: number, alternate?: string): HTMLLIElement {
  const row = document.createElement("li");
  row.className = "deck-entry-row";
  row.dataset.entryId = entryId;
  row.getBoundingClientRect = () =>
    ({
      top,
      bottom: top + 50,
      left: 0,
      right: 100,
      width: 100,
      height: 50,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  if (alternate) {
    const thumbnail = document.createElement("div");
    thumbnail.className = "deck-entry-thumbnail";
    const image = document.createElement("img");
    image.dataset.deckAlternate = alternate;
    thumbnail.append(image);
    row.append(thumbnail);
  }
  document.body.append(row);
  return row;
}

function Harness(props: Parameters<typeof useDeckHoverPreview>[0]) {
  hook = useDeckHoverPreview(props);
  return null;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(props: Parameters<typeof useDeckHoverPreview>[0]) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Harness {...props} />);
  });
}

const preloadedImages: FakeImage[] = [];

class FakeImage {
  decoding = "";
  src = "";
  fetchPriority = "";
  constructor() {
    preloadedImages.push(this);
  }
  decode() {
    return Promise.resolve();
  }
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  document.body.replaceChildren();
  root = undefined;
  container = undefined;
  resetPreloadedImages();
  preloadedImages.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a cached hover paints without another printing request", async () => {
  const fetchMock = vi.fn(async (input: string) =>
    Response.json({ state: "resolved", variants: [variant(new URL(input, BASE_URL).searchParams.get("printingId")!)] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  await render({ entries: [card], factsByEntry: new Map(), warmupKey: null });

  await act(async () => {
    hook.showHoverPreview(card);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.preview).toMatchObject({ entryId: card.entryId, state: "ready", variant: { printingId: printingA } });
  const requestsAfterFirst = fetchMock.mock.calls.length;

  await act(async () => {
    hook.showHoverPreview(card);
  });
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });
  expect(fetchMock.mock.calls.length).toBe(requestsAfterFirst);
});

test("two loads of one printing share one in-flight request", async () => {
  let resolveResponse: (response: Response) => void = () => {};
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        resolveResponse = resolve;
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  await render({ entries: [card], factsByEntry: new Map(), warmupKey: null });

  const first = hook.loadPreviewVariant(printingA);
  const second = hook.loadPreviewVariant(printingA);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolveResponse(Response.json({ state: "resolved", variants: [variant(printingA)] }));
    const [left, right] = await Promise.all([first, second]);
    expect(left.printingId).toBe(printingA);
    expect(right).toBe(left);
  });
});

test("a second mount with the same sharedCache shows a cached preview with no printings request", async () => {
  const fetchMock = vi.fn(async (input: string) =>
    Response.json({ state: "resolved", variants: [variant(new URL(input, BASE_URL).searchParams.get("printingId")!)] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  const sharedCache = new Map<string, Variant[]>();
  await render({ entries: [card], factsByEntry: new Map(), warmupKey: null, sharedCache });
  await act(async () => {
    hook.showHoverPreview(card);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });
  expect(sharedCache.has(printingA)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  fetchMock.mockClear();

  await render({ entries: [card], factsByEntry: new Map(), warmupKey: null, sharedCache });
  expect(hook.hasCachedPreview(printingA)).toBe(true);
  expect(hook.variants.get(printingA)?.printingId).toBe(printingA);
  await act(async () => hook.showHoverPreview(card));
  expect(hook.preview).toMatchObject({ entryId: card.entryId, state: "ready", variant: { printingId: printingA } });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("the idle batch fills the cache so a later hover makes no request", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  const requested: string[][] = [];
  const fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input, BASE_URL);
    const ids = (url.searchParams.get("printingIds") ?? "").split(",");
    requested.push(ids);
    return Response.json({
      printings: ids.map((id) => ({ printingId: id, result: { state: "resolved", variants: [variant(id)] } })),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const cards = [entry(printingA, 1), entry(printingB, 2)];
  await render({ entries: cards, factsByEntry: new Map(), warmupKey: "precon-1" });
  await flush();

  expect(requested).toEqual([[printingA, printingB]]);
  expect(hook.previewWarmupReady).toBe(true);
  expect(hook.hasCachedPreview(printingA)).toBe(true);

  fetchMock.mockClear();
  await act(async () => {
    hook.showHoverPreview(cards[0]!);
  });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });
});

test("a hover waits for the in-flight batch that carries its printing", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  const requested: string[] = [];
  let resolveBatch: (response: Response) => void = () => {};
  const fetchMock = vi.fn((input: string) => {
    requested.push(input);
    return new Promise<Response>((resolve) => {
      resolveBatch = resolve;
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const cards = [entry(printingA, 1), entry(printingB, 2)];
  await render({ entries: cards, factsByEntry: new Map(), warmupKey: "join" });
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(new URL(requested[0]!, BASE_URL).searchParams.get("printingIds")?.split(",")).toEqual([printingA, printingB]);

  await act(async () => {
    hook.showHoverPreview(cards[0]!);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.preview).toMatchObject({ entryId: cards[0]!.entryId, state: "loading" });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveBatch(
      Response.json({
        printings: cards.map((card) => ({
          printingId: card.printing.state === "printing" ? card.printing.printingId : "",
          result: {
            state: "resolved",
            variants: [variant(card.printing.state === "printing" ? card.printing.printingId : "")],
          },
        })),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("a hover asks alone when the in-flight batch lacks its printing", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  const requested: string[] = [];
  let resolveBatch: (response: Response) => void = () => {};
  const fetchMock = vi.fn((input: string) => {
    requested.push(input);
    if (new URL(input, BASE_URL).searchParams.has("printingIds")) {
      return new Promise<Response>((resolve) => {
        resolveBatch = resolve;
      });
    }
    return Promise.resolve(
      Response.json({
        state: "resolved",
        variants: [variant(new URL(input, BASE_URL).searchParams.get("printingId")!)],
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  await render({ entries: [card], factsByEntry: new Map(), warmupKey: "missing" });
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    hook.showHoverPreview(card);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveBatch(Response.json({ printings: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(new URL(requested[1]!, BASE_URL).searchParams.get("printingId")).toBe(printingA);
  expect(new URL(requested[1]!, BASE_URL).searchParams.get("scope")).toBe("printing");
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });
});

test("a failed batch still lets the hover load", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  const requested: string[] = [];
  let rejectBatch: (error: Error) => void = () => {};
  const fetchMock = vi.fn((input: string) => {
    requested.push(input);
    if (new URL(input, BASE_URL).searchParams.has("printingIds")) {
      return new Promise<Response>((_, reject) => {
        rejectBatch = reject;
      });
    }
    return Promise.resolve(Response.json({ state: "resolved", variants: [variant(printingA)] }));
  });
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  await render({ entries: [card], factsByEntry: new Map(), warmupKey: "failed" });
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    hook.showHoverPreview(card);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.preview).toMatchObject({ state: "loading" });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    rejectBatch(new Error("The local service is unavailable."));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(new URL(requested[1]!, BASE_URL).searchParams.get("printingId")).toBe(printingA);
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });
});

test("a facts art refresh reuses the preview batch already in flight", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  let resolveBatch: (response: Response) => void = () => {};
  const requested: string[] = [];
  const fetchMock = vi.fn((input: string) => {
    requested.push(input);
    return new Promise<Response>((resolve) => {
      resolveBatch = resolve;
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  const facts = new Map<string, DeckEntryFacts>([
    [
      card.entryId,
      {
        entryId: card.entryId,
        art: {
          state: "known",
          printingId: printingA,
          faceIndex: 0,
          setCode: "TST",
          collectorNumber: "001",
          rarity: { state: "unknown", reason: "unresolved" },
          previewKind: "assigned",
          smallImage: true,
        },
      } as unknown as DeckEntryFacts,
    ],
  ]);
  await render({ entries: [card], factsByEntry: new Map(), warmupKey: "art-refresh" });
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    root?.render(<Harness entries={[card]} factsByEntry={facts} warmupKey="art-refresh" />);
  });
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(new URL(requested[0]!, BASE_URL).searchParams.get("printingIds")).toBe(printingA);

  await act(async () => {
    resolveBatch(
      Response.json({
        printings: [{ printingId: printingA, result: { state: "resolved", variants: [variant(printingA)] } }],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(hook.hasCachedPreview(printingA)).toBe(true);
  expect(hook.previewWarmupReady).toBe(true);
});

test("requests the viewport's printings before offscreen rows", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  const requested: string[][] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const ids = (new URL(input, BASE_URL).searchParams.get("printingIds") ?? "").split(",");
    requested.push(ids);
    return Response.json({
      printings: ids.map((id) => ({ printingId: id, result: { state: "resolved", variants: [variant(id)] } })),
    });
  });
  const offscreen = entry(printingA, 1);
  const visibleLast = entry(printingB, 2);
  const visibleFirst = entry(printingC, 3);
  addRow(visibleFirst.entryId, 100);
  addRow(offscreen.entryId, 5000);
  addRow(visibleLast.entryId, 200);

  await render({ entries: [offscreen, visibleLast, visibleFirst], factsByEntry: new Map(), warmupKey: "visible" });
  await flush();

  expect(requested[0]).toEqual([printingC, printingB, printingA]);
});

test("publishes a batch, warms its visible back, then alternate art before the next batch", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  const manyPrintings = Array.from({ length: 27 }, (_, index) =>
    printingIdSchema.parse(`20000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`),
  );
  const variantsById = new Map<string, unknown>(
    manyPrintings.map((id, index) => [id, index === 0 ? flippableVariant(id) : variant(id)]),
  );
  const cards = manyPrintings.map((id, index) => entry(id, index + 1));
  addRow(cards[0]!.entryId, 100, `/api/images/${manyPrintings[0]}/0/normal`);
  addRow(cards[1]!.entryId, 200, `/api/images/${manyPrintings[1]}/0/normal`);
  let resolveSecondBatch: (response: Response) => void = () => {};
  let calls = 0;
  vi.stubGlobal("fetch", (input: string) => {
    calls += 1;
    const ids = (new URL(input, BASE_URL).searchParams.get("printingIds") ?? "").split(",");
    const body = {
      printings: ids.map((id) => ({
        printingId: id,
        result: { state: "resolved", variants: [variantsById.get(id)!] },
      })),
    };
    if (calls === 1) return Promise.resolve(Response.json(body));
    return new Promise<Response>((resolve) => {
      resolveSecondBatch = resolve;
    });
  });

  await render({ entries: cards, factsByEntry: new Map(), warmupKey: "batches" });
  await flush();
  await vi.waitFor(() => expect(hook.variants.size).toBe(25));

  const back = `/api/images/${manyPrintings[0]}/1/normal`;
  const alternate = `/api/images/${manyPrintings[0]}/0/normal`;
  const sources = preloadedImages.map(({ src }) => src);
  expect(sources[0]).toBe(back);
  expect(sources).toContain(alternate);
  expect(sources.indexOf(back)).toBeLessThan(sources.indexOf(alternate));
  expect(hook.variants.size).toBe(25);

  await act(async () => {
    resolveSecondBatch(
      Response.json({
        printings: manyPrintings.slice(25).map((id) => ({
          printingId: id,
          result: { state: "resolved", variants: [variantsById.get(id)!] },
        })),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.variants.size).toBe(27);
});

test("preloads the first screen's normal fronts before idle and skips art already on screen", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  // Keep the idle back/alternate batches queued so this checks the front pass alone.
  vi.stubGlobal("requestIdleCallback", () => 1);
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ printings: [] })),
  );
  const card = entry(printingA, 1);
  const row = addRow(card.entryId, 100);
  const thumbnail = document.createElement("div");
  thumbnail.className = "deck-entry-thumbnail";
  const front = document.createElement("img");
  front.setAttribute("src", `/api/images/${printingA}/0/small`);
  thumbnail.append(front);
  row.append(thumbnail);
  const facts = new Map<string, DeckEntryFacts>([
    [
      card.entryId,
      {
        entryId: card.entryId,
        art: {
          state: "known",
          printingId: printingA,
          faceIndex: 0,
          setCode: "TST",
          collectorNumber: "001",
          rarity: { state: "unknown", reason: "unresolved" },
          previewKind: "assigned",
          smallImage: true,
        },
      } as unknown as DeckEntryFacts,
    ],
  ]);

  await render({ entries: [card], factsByEntry: facts, warmupKey: "fronts" });
  await flush();

  const sources = preloadedImages.map(({ src }) => src);
  expect(sources).toContain(`/api/images/${printingA}/0/normal`);
  expect(sources).not.toContain(`/api/images/${printingA}/0/small`);
});

test("waits for scrolling to settle before warming the viewport it lands on", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("fetch", async (input: string) => {
    const ids = (new URL(input, BASE_URL).searchParams.get("printingIds") ?? "").split(",");
    return Response.json({
      printings: ids.map((id) => ({ printingId: id, result: { state: "resolved", variants: [variant(id)] } })),
    });
  });
  const topCard = entry(printingA, 1);
  const lowerCard = entry(printingB, 2);
  const topRow = addRow(topCard.entryId, 100, "/alt-top");
  const lowerRow = addRow(lowerCard.entryId, 5000, "/alt-lower");

  await render({ entries: [topCard, lowerCard], factsByEntry: new Map(), warmupKey: "scroll" });
  await flush();
  expect(preloadedImages.map(({ src }) => src)).toContain("/alt-top");
  expect(preloadedImages.map(({ src }) => src)).not.toContain("/alt-lower");

  // A jump or smooth scroll passes the intermediate rows; only the landed viewport warms.
  topRow.getBoundingClientRect = lowerRow.getBoundingClientRect.bind(lowerRow);
  lowerRow.getBoundingClientRect = () =>
    ({
      top: 100,
      bottom: 150,
      left: 0,
      right: 100,
      width: 100,
      height: 50,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    }) as DOMRect;
  await act(async () => {
    window.dispatchEvent(new Event("scroll"));
  });
  expect(preloadedImages.map(({ src }) => src)).not.toContain("/alt-lower");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(preloadedImages.map(({ src }) => src)).toContain("/alt-lower");
});

test("the view opens on its first commander and keeps a hovered card until it leaves", async () => {
  const fetchMock = vi.fn(async (input: string) =>
    Response.json({ state: "resolved", variants: [variant(new URL(input, BASE_URL).searchParams.get("printingId")!)] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const firstCommander = { ...entry(printingA, 1), board: "commander" as const };
  const secondCommander = { ...entry(printingB, 2), board: "commander" as const };
  const card = entry(printingB, 3);
  const entries = [card, firstCommander, secondCommander];

  await render({ entries, factsByEntry: new Map(), warmupKey: null });
  expect(hook.preview).toMatchObject({ entryId: firstCommander.entryId, state: "loading" });

  await act(async () => {
    hook.showHoverPreview(card);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.preview).toMatchObject({ entryId: card.entryId, state: "ready" });

  // A save replaces the entry array, not the card in the preview.
  await act(async () => {
    root?.render(<Harness entries={entries} factsByEntry={new Map()} warmupKey={null} />);
  });
  expect(hook.preview?.entryId).toBe(card.entryId);

  // Once the hovered card leaves the list, the preview defaults again.
  await act(async () => {
    root?.render(<Harness entries={[firstCommander, secondCommander]} factsByEntry={new Map()} warmupKey={null} />);
  });
  expect(hook.preview).toMatchObject({ entryId: firstCommander.entryId, state: "loading" });
});

test("unmounting cancels a warm-up that has not started and aborts one in flight", async () => {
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
  vi.stubGlobal("Image", FakeImage);
  const flushFrames = () => {
    for (let guard = 0; frames.length > 0 && guard < 10; guard += 1) frames.shift()?.();
    for (const idle of idles.splice(0)) idle();
  };
  const fetchMock = vi.fn(async () => Response.json({ printings: [] }));
  vi.stubGlobal("fetch", fetchMock);
  await render({ entries: [entry(printingA, 1)], factsByEntry: new Map(), warmupKey: "precon-1" });
  await act(async () => root?.unmount());
  root = undefined;
  flushFrames();
  expect(fetchMock).not.toHaveBeenCalled();

  // A batch already in flight is aborted by the same cleanup.
  const signals: Array<{ url: string; signal?: AbortSignal }> = [];
  const pending = vi.fn(
    (input: string, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        signals.push({ url: input, signal: init?.signal ?? undefined });
        setTimeout(() => resolve(Response.json({ printings: [] })), 0);
      }),
  );
  vi.stubGlobal("fetch", pending);
  await render({ entries: [entry(printingA, 1)], factsByEntry: new Map(), warmupKey: "precon-2" });
  await act(async () => {
    flushFrames();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const batch = signals.find((call) => new URL(call.url, BASE_URL).searchParams.has("printingIds"));
  expect(batch).toBeDefined();
  expect(batch?.signal?.aborted).toBe(false);
  await act(async () => root?.unmount());
  expect(batch?.signal?.aborted).toBe(true);
});

test("a facts refresh with equal entries keeps the in-flight warm-up batch", async () => {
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
  vi.stubGlobal("Image", FakeImage);
  const flushFrames = () => {
    for (let guard = 0; frames.length > 0 && guard < 10; guard += 1) frames.shift()?.();
    for (const idle of idles.splice(0)) idle();
  };
  const signals: Array<{ url: string; signal?: AbortSignal }> = [];
  const requested: string[][] = [];
  const resolvers: Array<(response: Response) => void> = [];
  const fetchMock = vi.fn((input: string, init?: RequestInit) => {
    signals.push({ url: input, signal: init?.signal ?? undefined });
    requested.push((new URL(input, BASE_URL).searchParams.get("printingIds") ?? "").split(","));
    return new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const card = entry(printingA, 1);
  const facts = () =>
    new Map<string, DeckEntryFacts>([
      [
        card.entryId,
        {
          entryId: card.entryId,
          art: {
            state: "known",
            printingId: printingA,
            faceIndex: 0,
            setCode: "TST",
            collectorNumber: "001",
            rarity: { state: "unknown", reason: "unresolved" },
            previewKind: "assigned",
            smallImage: true,
          },
        } as unknown as DeckEntryFacts,
      ],
    ]);
  addRow(card.entryId, 100);
  await render({ entries: [card], factsByEntry: facts(), warmupKey: "precon-equal" });
  await act(async () => {
    flushFrames();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(requested).toEqual([[printingA]]);
  const firstBatch = signals[0]!;
  expect(firstBatch.signal?.aborted).toBe(false);

  // A precon facts refresh rebuilds the entries array and facts Map with equal contents.
  await act(async () => {
    root?.render(<Harness entries={[entry(printingA, 1)]} factsByEntry={facts()} warmupKey="precon-equal" />);
  });
  expect(firstBatch.signal?.aborted).toBe(false);
  expect(requested).toEqual([[printingA]]);

  // The held batch still fills the cache, so a hover makes no request.
  await act(async () => {
    resolvers[0]!(
      Response.json({
        printings: [{ printingId: printingA, result: { state: "resolved", variants: [variant(printingA)] } }],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(hook.hasCachedPreview(printingA)).toBe(true);
  await act(async () => {
    hook.showHoverPreview(card);
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(hook.preview).toMatchObject({ state: "ready", variant: { printingId: printingA } });

  // Changing a target printing still restarts the warm-up and aborts the old batch.
  addRow(entry(printingB, 2).entryId, 100);
  await act(async () => {
    root?.render(<Harness entries={[entry(printingB, 2)]} factsByEntry={new Map()} warmupKey="precon-change" />);
  });
  await act(async () => {
    flushFrames();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(requested).toEqual([[printingA], [printingB]]);
  const secondBatch = signals[1]!;
  expect(secondBatch.signal?.aborted).toBe(false);
  await act(async () => {
    root?.render(<Harness entries={[entry(printingC, 2)]} factsByEntry={new Map()} warmupKey="precon-change" />);
  });
  expect(secondBatch.signal?.aborted).toBe(true);
});
