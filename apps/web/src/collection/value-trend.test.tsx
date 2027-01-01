// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ValueTrend } from "./value-trend.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const year = new Date().getFullYear();
const day = (month: number, date: number) =>
  `${year}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
const ALPHA = "11111111-1111-4111-8111-111111111111";
const BRAVO = "22222222-2222-4222-8222-222222222222";

type Point = { day: string; knownValue: string; pricedCopies: number; unpricedCopies: number };
type Request = {
  path: string;
  signal?: AbortSignal | null;
  reply: (body: unknown, status?: number) => Promise<void>;
};
let requests: Request[];
let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (path: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const request: Request = {
            path,
            signal: init?.signal,
            reply: async (body, status = 200) => {
              resolve(Response.json(body, { status }));
              await flush();
            },
          };
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          requests.push(request);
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
});

const render = (props: { collectionId?: string; hideValues?: boolean; active?: boolean }) =>
  act(async () => root.render(<ValueTrend hideValues={false} active {...props} />));
const trend = () => container.querySelector(".collection-value-trend");
const history = (points: Point[]) => ({ currency: "USD", points });

describe("collection value trend", () => {
  it("shows the change line, full-width chart, note and unpriced count for the whole collection", async () => {
    await render({});
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]!.path, "http://127.0.0.1");
    expect(url.pathname).toBe("/api/price-history/collection");
    expect(url.searchParams.get("currency")).toBe("USD");
    expect(url.searchParams.get("days")).toBe("90");
    expect(url.searchParams.has("collectionId")).toBe(false);
    await requests[0]!.reply(
      history([
        { day: day(11, 26), knownValue: "100.00", pricedCopies: 10, unpricedCopies: 12 },
        { day: day(12, 1), knownValue: "112.40", pricedCopies: 10, unpricedCopies: 12 },
      ]),
    );
    expect(trend()).not.toBeNull();
    expect(container.textContent).toContain("Up $12.40 (12%) since Nov 26");
    expect(container.textContent).toContain("Your cards today at each day's price.");
    expect(container.textContent).toContain("12 cards have no price.");
    const chart = container.querySelector(".collection-value-trend__chart")!;
    expect(chart.getAttribute("viewBox")).toBe("0 0 100 32");
    expect(chart.getAttribute("preserveAspectRatio")).toBe("none");
    expect(container.querySelectorAll(".collection-value-trend polyline")).toHaveLength(1);
    expect(container.querySelector(".collection-value-trend polyline")!.getAttribute("vector-effect")).toBe(
      "non-scaling-stroke",
    );
  });

  it("breaks the line at a day without prices and leaves the unpriced line out when none are unpriced", async () => {
    await render({ collectionId: ALPHA });
    const url = new URL(requests[0]!.path, "http://127.0.0.1");
    expect(url.searchParams.get("collectionId")).toBe(ALPHA);
    await requests[0]!.reply(
      history([
        { day: day(11, 26), knownValue: "100.00", pricedCopies: 10, unpricedCopies: 1 },
        { day: day(11, 28), knownValue: "0.00", pricedCopies: 0, unpricedCopies: 11 },
        { day: day(12, 1), knownValue: "120.00", pricedCopies: 11, unpricedCopies: 0 },
      ]),
    );
    expect(container.textContent).toContain("Up $20.00 (20%) since Nov 26");
    const lines = [...container.querySelectorAll(".collection-value-trend polyline")];
    expect(lines).toHaveLength(2);
    expect(lines[0]!.getAttribute("points")!.split(" ")).toHaveLength(1);
    expect(lines[0]!.getAttribute("points")!.startsWith("0.00,")).toBe(true);
    expect(lines[1]!.getAttribute("points")!.split(" ")).toHaveLength(1);
    expect(lines[1]!.getAttribute("points")!.startsWith("100.00,")).toBe(true);
    expect(container.textContent).not.toContain("no price");
  });

  it("leaves out no history or fewer than two known days without a word", async () => {
    await render({});
    await requests[0]!.reply(history([]));
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");

    await render({ collectionId: ALPHA });
    await requests[1]!.reply(
      history([
        { day: day(11, 26), knownValue: "100.00", pricedCopies: 10, unpricedCopies: 1 },
        { day: day(12, 1), knownValue: "0.00", pricedCopies: 0, unpricedCopies: 11 },
      ]),
    );
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("makes no request and shows nothing when values are hidden or the tab is inactive", async () => {
    await render({ hideValues: true });
    await flush();
    expect(requests).toHaveLength(0);
    expect(container.textContent).toBe("");

    await render({ active: false });
    await flush();
    expect(requests).toHaveLength(0);
    expect(container.textContent).toBe("");
  });

  it("leaves out only the line when the read fails", async () => {
    await render({});
    await requests[0]!.reply({ error: "Price history unavailable" }, 503);
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("never shows the last binder's line and ignores a late answer after a binder switch", async () => {
    await render({ collectionId: ALPHA });
    await render({ collectionId: BRAVO });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.signal?.aborted).toBe(true);
    expect(trend()).toBeNull();

    await requests[1]!.reply(
      history([
        { day: day(11, 26), knownValue: "20.00", pricedCopies: 1, unpricedCopies: 1 },
        { day: day(12, 1), knownValue: "25.00", pricedCopies: 1, unpricedCopies: 1 },
      ]),
    );
    expect(container.textContent).toContain("Up $5.00 (25%) since Nov 26");
    expect(container.textContent).toContain("1 card has no price.");

    await requests[0]!.reply(
      history([
        { day: day(11, 26), knownValue: "100.00", pricedCopies: 2, unpricedCopies: 0 },
        { day: day(12, 1), knownValue: "200.00", pricedCopies: 2, unpricedCopies: 0 },
      ]),
    );
    expect(container.textContent).toContain("Up $5.00 (25%) since Nov 26");
    expect(container.textContent).not.toContain("Up $100.00");

    await act(async () => root.unmount());
    expect(requests[1]!.signal?.aborted).toBe(true);
    root = createRoot(container);
  });
});
