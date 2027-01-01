// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectionPublicationChangedEvent } from "../collection/collection-publication-signal.js";
import { useOwnedCounts } from "./owned-counts.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const oracle = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const printing = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const countsFor = (quantity: number) => ({
  counts: [
    {
      printingId: printing(1),
      finish: "nonfoil",
      quantity,
      holders: [{ kind: "binder", collectionId: printing(50), displayName: "Trades", quantity }],
    },
  ],
});

type Pending = {
  path: string;
  signal: AbortSignal | undefined;
  reply: (body: unknown, status?: number) => Promise<void>;
};
let pending: Pending[];
let container: HTMLDivElement;
let root: Root;
const result = { current: undefined as ReturnType<typeof useOwnedCounts> };

function Probe({ oracleId }: { oracleId?: string }) {
  result.current = useOwnedCounts(oracleId);
  return <output>{String(result.current)}</output>;
}

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

beforeEach(() => {
  pending = [];
  result.current = undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (path: string, options?: RequestInit) =>
        new Promise<Response>((resolve) => {
          pending.push({
            path,
            signal: options?.signal ?? undefined,
            reply: async (body, status = 200) => {
              resolve(Response.json(body, { status }));
              await flush();
            },
          });
        }),
    ),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render(oracleId?: string) {
  await act(async () => root.render(<Probe oracleId={oracleId} />));
}

describe("useOwnedCounts", () => {
  it("starts undefined, returns counts, and rereads on the publication event", async () => {
    await render(oracle(1));
    expect(result.current).toBeUndefined();
    expect(pending.map((request) => request.path)).toEqual([`/api/collection/printing-counts?oracleId=${oracle(1)}`]);
    await pending[0]!.reply(countsFor(2));
    expect(result.current).toEqual(countsFor(2).counts);
    window.dispatchEvent(new Event(collectionPublicationChangedEvent));
    expect(pending).toHaveLength(2);
    expect(pending[1]!.path).toBe(`/api/collection/printing-counts?oracleId=${oracle(1)}`);
    await pending[1]!.reply(countsFor(4));
    expect(result.current).toEqual(countsFor(4).counts);
  });

  it("aborts a stale read and never shows the previous card's counts", async () => {
    await render(oracle(1));
    const first = pending[0]!;
    await render(oracle(2));
    expect(first.signal?.aborted).toBe(true);
    expect(result.current).toBeUndefined();
    const second = pending[1]!;
    await second.reply(countsFor(4));
    expect(result.current).toEqual(countsFor(4).counts);
    await first.reply(countsFor(2));
    expect(result.current).toEqual(countsFor(4).counts);
  });

  it("returns null after a failed read", async () => {
    await render(oracle(1));
    await pending[0]!.reply({ error: "Unavailable" }, 503);
    expect(result.current).toBeNull();
  });

  it("makes no request and stays undefined without an oracleId", async () => {
    await render(undefined);
    expect(result.current).toBeUndefined();
    expect(pending).toEqual([]);
  });
});
