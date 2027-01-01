// @vitest-environment happy-dom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PrintingPicker } from "../decks/printing-picker.js";
import { printingLanguageKey } from "../printing-language-preference.js";
import type { Variant } from "../shared/types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const oracleId = "10000000-0000-4000-8000-000000000001";
const id = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const option = (number: number, finish: Variant["finish"] = "nonfoil", language = "en") => ({
  printingId: id(number),
  canonicalName: "Fixture",
  setCode: "TST",
  collectorNumber: String(number),
  language,
  finish,
  eligible: true,
  comparisonPrice: { state: "known", amount: "37.42", observationId: 1 } as const,
  images: [
    {
      faceIndex: -1,
      status: "highres_scan" as const,
      normalUri: { state: "known" as const, value: `https://fixture.invalid/${number}.jpg` },
      smallUri: { state: "known" as const, value: `https://fixture.invalid/${number}-small.jpg` },
      provider: "fixture",
      sourceSnapshotId: "fixture",
    },
  ],
});
const readOptions = (...variants: ReturnType<typeof option>[]) => Response.json({ state: "resolved", variants });
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 10)));
const sheet = () => container.querySelector<HTMLElement>(".deck-printing-sheet");
const rows = () => [...(sheet()?.querySelectorAll<HTMLElement>("[data-printing-id]") ?? [])];
const button = (name: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
const click = async (target: HTMLButtonElement) => act(async () => target.click());

async function openPicker() {
  const onSaveQuantity = vi.fn<NonNullable<ComponentProps<typeof PrintingPicker>["onSaveQuantity"]>>(
    async () => "Printing quantity updated.",
  );
  await act(async () =>
    root.render(
      <PrintingPicker
        cardName="Fixture"
        oracleId={oracleId}
        currentPrintingId={id(1)}
        currentFinish="nonfoil"
        unassignedQuantity={0}
        counts={{ counts: new Map([[`${id(1)}:nonfoil`, 1]]), unassigned: 0 }}
        onSaveQuantity={onSaveQuantity}
        onClose={vi.fn()}
        closeRef={{ current: null }}
        dialogLabel="Change printing for Fixture"
      />,
    ),
  );
  return { onSaveQuantity };
}

describe("expanded printing picker", () => {
  it("reveals more rows, retries a failed later read in place, and ends without duplicates", async () => {
    window.localStorage.setItem(printingLanguageKey, "on");
    const observers: Array<{ report: (isIntersecting: boolean) => void; disconnect: ReturnType<typeof vi.fn> }> = [];
    const variants = Array.from({ length: 63 }, (_, index) => option(index + 1));
    const replies = [
      readOptions(...variants, option(62), option(62, "foil")),
      Response.json({ error: "Later options unavailable" }, { status: 503 }),
      readOptions(option(61), option(64, "nonfoil", "ja")),
    ];
    const fetch = vi.fn(async (url: string) => {
      if (String(url).startsWith("/api/collection/printing-counts")) return Response.json({ counts: [] });
      const reply = replies.shift();
      if (!reply) throw new Error(`Unexpected options request ${url}`);
      return reply;
    });
    const optionsCalls = () => fetch.mock.calls.filter(([url]) => !String(url).includes("printing-counts")).length;
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        readonly disconnect = vi.fn();
        constructor(report: IntersectionObserverCallback, options: IntersectionObserverInit) {
          expect(options.root).toBe(sheet()?.querySelector(".deck-printing-sheet-list"));
          observers.push({
            report: (isIntersecting) =>
              report([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
            disconnect: this.disconnect,
          });
        }
        observe() {}
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    await openPicker();
    expect(rows()).toHaveLength(60);
    const [observer] = observers;
    await act(async () => observer!.report(false));
    expect(rows()).toHaveLength(60);
    await act(async () => {
      observer!.report(true);
      observer!.report(true);
    });
    expect(rows()).toHaveLength(63);
    expect(observer!.disconnect).toHaveBeenCalled();
    expect(optionsCalls()).toBe(1);
    expect(fetch.mock.calls.some(([url]) => String(url).includes("scope=oracle"))).toBe(false);
    await act(async () => {
      observers[1]!.report(true);
      observers[1]!.report(true);
    });
    expect(optionsCalls()).toBe(2);
    expect(rows()).toHaveLength(63);
    expect(sheet()?.textContent).toContain("Later options unavailable");
    await click(button("Retry", sheet()!));
    expect(rows()).toHaveLength(64);
    expect(new Set(rows().map((row) => row.dataset.printingId)).size).toBe(64);
    expect(optionsCalls()).toBe(3);
    expect(sheet()?.querySelector(".deck-printing-sheet-sentinel")).toBeNull();
  });

  it("offers Retry on a failed options read and recovers in place without the broader language read", async () => {
    const replies = [
      Response.json({ error: "Offline fixture" }, { status: 503 }),
      readOptions(option(1), option(2), option(2, "nonfoil", "ja")),
    ];
    const fetch = vi.fn(async (url: string) => {
      if (String(url).startsWith("/api/collection/printing-counts")) return Response.json({ counts: [] });
      const reply = replies.shift();
      if (!reply) throw new Error(`Unexpected options request ${url}`);
      return reply;
    });
    const optionsCalls = () => fetch.mock.calls.filter(([url]) => !String(url).includes("printing-counts")).length;
    vi.stubGlobal("fetch", fetch);
    await openPicker();
    expect(sheet()?.textContent).toContain("Could not load printings: Offline fixture");
    expect(sheet()?.textContent).not.toContain("No eligible printings");
    await click(button("Retry", sheet()!));
    expect(rows()).toHaveLength(1);
    expect(sheet()?.textContent).not.toContain("Offline fixture");
    expect(sheet()?.textContent).not.toContain("· JA");
    expect(optionsCalls()).toBe(2);
    expect(fetch.mock.calls.some(([url]) => String(url).includes("scope=oracle"))).toBe(false);
  });

  it("shows art plus Normal/Foil quantity only, with no finish, use or price controls", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => readOptions(option(1), option(2), option(2, "foil"))),
    );
    const { onSaveQuantity } = await openPicker();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]!.querySelector("h3")?.textContent).toContain("TST · TST");
    expect(rows()[1]!.querySelectorAll(".deck-printing-sheet-finish strong")).toHaveLength(2);
    expect(
      [...rows()[1]!.querySelectorAll(".deck-printing-sheet-finish strong")].map((label) => label.textContent),
    ).toEqual(["Regular", "Foil"]);
    expect(sheet()?.querySelector('[role="group"][aria-label="Printing finish"]')).toBeNull();
    expect([...sheet()!.querySelectorAll("button")].map((item) => item.textContent)).not.toContain("Regular");
    expect([...sheet()!.querySelectorAll("button")].map((item) => item.getAttribute("aria-label"))).not.toContain(
      "TST #1 · Regular · Current",
    );
    expect(sheet()?.textContent).toContain("37.42");
    await click(button("Increase Regular TST 2 quantity", rows()[1]!));
    await flush();
    expect(onSaveQuantity).not.toHaveBeenCalled();
    await click(button("Close printing choices", sheet()!));
    expect(onSaveQuantity).toHaveBeenCalledExactlyOnceWith(
      [
        expect.objectContaining({
          option: expect.objectContaining({ printingId: id(2), finish: "nonfoil" }),
          quantity: 1,
        }),
      ],
      expect.objectContaining({ printingId: id(1), finish: "nonfoil" }),
    );
  });

  it("offers an art-only zoom", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => readOptions(option(1), option(2))),
    );
    await openPicker();
    expect(sheet()?.querySelector(".deck-printing-current")).toBeNull();
    await click(button("Zoom Fixture TST 1 art", sheet()!));
    expect(sheet()?.querySelector(".deck-printing-zoom img")?.getAttribute("src")).toBe(
      `/api/images/${id(1)}/-1/normal`,
    );
    expect(sheet()?.querySelector(".low-res-mark")).toBeNull();
    await click(button("Close art zoom", sheet()!));
    expect(sheet()?.querySelector(".deck-printing-zoom")).toBeNull();
  });

  it("marks a low-resolution zoom, and the mark does not close it (#2007)", async () => {
    const soft = option(1);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          state: "resolved",
          variants: [{ ...soft, images: soft.images.map((image) => ({ ...image, status: "lowres" })) }],
        }),
      ),
    );
    await openPicker();
    await click(button("Zoom Fixture TST 1 art", sheet()!));
    await click(button("Low-resolution picture", sheet()!));
    expect(sheet()?.querySelector(".deck-printing-zoom img")).not.toBeNull();
  });
});
