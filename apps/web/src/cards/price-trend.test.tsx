// @vitest-environment happy-dom
import type { Finish } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PriceTrend } from "./price-trend.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const year = new Date().getFullYear();
const day = (month: number, date: number, atYear = year) =>
  `${atYear}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
const history = (points: Array<{ day: string; amount: string | null }>, finish = "nonfoil") => ({
  currency: "USD",
  finish,
  points,
});

type Request = { path: string; reply: (body: unknown, status?: number) => Promise<void> };
let requests: Request[];
let container: HTMLDivElement;
let root: Root;
let nextPrinting = 1;
const printingId = () => `40000000-0000-4000-8000-${String(nextPrinting++).padStart(12, "0")}`;

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (path: string) =>
        new Promise<Response>((resolve) => {
          requests.push({
            path,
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
});

async function renderTrend(props: { printingId?: string; finish?: Finish | null }) {
  await act(async () => root.render(<PriceTrend {...props} />));
}
const trend = () => container.querySelector(".card-view-trend");
const text = () => trend()?.textContent ?? "";
const polylines = () => [...container.querySelectorAll(".card-view-trend polyline")];

describe("price change text", () => {
  it("shows an upward change with the percent and the first known day", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.path).toContain(`/api/price-history/printings/${id}?`);
    expect(requests[0]!.path).toContain("finish=nonfoil");
    expect(requests[0]!.path).toContain("currency=USD");
    expect(requests[0]!.path).toContain("days=90");
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "8.00" },
        { day: day(12, 1), amount: "9.20" },
      ]),
    );
    expect(text()).toBe(`Up $1.20 (15%) since Nov 26`);
    const svg = container.querySelector(".card-view-trend svg")!;
    expect(svg.getAttribute("width")).toBe("96");
    expect(svg.getAttribute("height")).toBe("24");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelectorAll(".card-view-trend path, .card-view-trend line")).toHaveLength(0);
    const line = polylines()[0]!;
    expect(line.getAttribute("fill")).toBe("none");
    expect(line.getAttribute("stroke")).toBe("var(--accent)");
  });

  it("shows a downward change with the percent", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "14.00" },
        { day: day(12, 1), amount: "13.60" },
      ]),
    );
    expect(text()).toBe(`Down $0.40 (3%) since Nov 26`);
  });

  it("shows no change and draws a flat line in the middle", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "5.00" },
        { day: day(12, 1), amount: "5.00" },
      ]),
    );
    expect(text()).toBe(`No change since Nov 26`);
    expect(polylines()[0]!.getAttribute("points")).toBe("0.00,12.00 96.00,12.00");
  });

  it("says under 1% when the percent rounds to zero", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "100.00" },
        { day: day(12, 1), amount: "100.40" },
      ]),
    );
    expect(text()).toBe(`Up $0.40 (under 1%) since Nov 26`);
  });

  it("leaves the percent out when the first amount is zero", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "0.00" },
        { day: day(12, 1), amount: "1.20" },
      ]),
    );
    expect(text()).toBe(`Up $1.20 since Nov 26`);
  });

  it("shows the year of the first known day when it is not this year", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 26, year - 1), amount: "4.00" },
        { day: day(12, 1), amount: "5.00" },
      ]),
    );
    expect(text()).toBe(`Up $1.00 (25%) since Nov 26, ${year - 1}`);
  });
});

describe("the chart", () => {
  it("breaks the line at an unknown day and leaves one polyline per run", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 24), amount: "1.00" },
        { day: day(11, 25), amount: "2.00" },
        { day: day(11, 26), amount: null },
        { day: day(11, 27), amount: "3.00" },
        { day: day(11, 28), amount: "4.00" },
      ]),
    );
    const lines = polylines();
    expect(lines).toHaveLength(2);
    expect(lines[0]!.getAttribute("points")!.split(" ")).toHaveLength(2);
    expect(lines[1]!.getAttribute("points")!.split(" ")).toHaveLength(2);
    expect(lines[0]!.getAttribute("points")!.split(" ")[0]!.startsWith("0.00,")).toBe(true);
    expect(lines[1]!.getAttribute("points")!.split(" ")[0]!.startsWith("72.00,")).toBe(true);
  });
});

describe("too little history", () => {
  it("shows nothing with no known points or one known point", async () => {
    const empty = printingId();
    await renderTrend({ printingId: empty, finish: "nonfoil" });
    await requests[0]!.reply(history([]));
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");

    const one = printingId();
    await renderTrend({ printingId: one, finish: "nonfoil" });
    await requests[1]!.reply(history([{ day: day(11, 26), amount: "2.00" }]));
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("shows nothing when the latest day is unknown", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "2.00" },
        { day: day(11, 27), amount: "3.00" },
        { day: day(11, 28), amount: null },
      ]),
    );
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("shows nothing when the read fails", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply({ error: "Price history unavailable" }, 503);
    expect(trend()).toBeNull();
    expect(container.textContent).toBe("");
  });
});

describe("requests", () => {
  it("makes no request when the finish is unknown", async () => {
    await renderTrend({ printingId: printingId(), finish: null });
    await flush();
    expect(requests).toHaveLength(0);
    expect(trend()).toBeNull();
  });

  it("asks again when the finish changes and ignores the late first answer", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await renderTrend({ printingId: id, finish: "foil" });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.path).toContain("finish=nonfoil");
    expect(requests[1]!.path).toContain("finish=foil");
    await requests[1]!.reply(
      history(
        [
          { day: day(11, 26), amount: "2.00" },
          { day: day(11, 27), amount: "3.00" },
        ],
        "foil",
      ),
    );
    expect(text()).toBe(`Up $1.00 (50%) since Nov 26`);
    await requests[0]!.reply(
      history([
        { day: day(11, 26), amount: "2.00" },
        { day: day(11, 27), amount: "4.00" },
      ]),
    );
    expect(text()).toBe(`Up $1.00 (50%) since Nov 26`);
  });

  it("asks again when the view is opened again, so a card update or an earlier failure is not kept", async () => {
    const id = printingId();
    await renderTrend({ printingId: id, finish: "nonfoil" });
    await requests[0]!.reply({ error: "Price history unavailable" }, 503);
    expect(trend()).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderTrend({ printingId: id, finish: "nonfoil" });
    expect(requests).toHaveLength(2);
    await requests[1]!.reply(
      history([
        { day: day(11, 26), amount: "2.00" },
        { day: day(11, 27), amount: "3.00" },
      ]),
    );
    expect(text()).toBe(`Up $1.00 (50%) since Nov 26`);
  });
});
