// @vitest-environment happy-dom
import { type DeckEntry, deckEntryIdSchema, oracleIdSchema, printingIdSchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { printingLanguageKey } from "../printing-language-preference.js";
import { DeckPrintingDialog } from "./deck-printing-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const oracleId = oracleIdSchema.parse("40000000-0000-4000-8000-000000000099");
const entry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("30000000-0000-4000-8000-000000000001"),
  board: "mainboard",
  quantity: 1,
  name: "Mixed Availability Fixture",
  identity: { state: "known", oracleId },
  printing: {
    state: "printing",
    printingId: printingIdSchema.parse("30000000-0000-4000-8000-000000000001"),
    finish: { state: "exact", value: "nonfoil" },
  },
};
const id = (number: number) => `30000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const image = (faceIndex: number) => ({
  faceIndex: faceIndex > 20 ? -1 : faceIndex,
  status: "highres_scan",
  normalUri: { state: "known", value: `https://fixture.invalid/${faceIndex}.jpg` },
  smallUri: { state: "known", value: `https://fixture.invalid/${faceIndex}-small.jpg` },
  provider: "fixture",
});
const option = (number: number, language = "en", finish = "nonfoil") => ({
  printingId: id(number),
  canonicalName: "Mixed Availability Fixture",
  setCode: "MIX",
  setName: "Mixed Set",
  collectorNumber: String(number),
  language,
  finish,
  eligible: true,
  images: [image(number)],
});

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

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 30)));

function stubFetch(variants: unknown[], counts?: unknown[] | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).startsWith("/api/collection/printing-counts")) {
        return counts === null
          ? Response.json({ error: "Counts unavailable" }, { status: 503 })
          : Response.json({ counts: counts ?? [] });
      }
      return new Response(JSON.stringify({ state: "resolved", variants }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

const countRow = (printingId: string, finish: string, quantity: number) => ({
  printingId,
  finish,
  quantity,
  holders: [{ kind: "binder", collectionId: id(50), displayName: "Binder", quantity }],
});

async function open(onSaveQuantity = vi.fn(async () => "Printing quantity updated.")) {
  await act(async () =>
    root.render(
      <DeckPrintingDialog
        entry={entry}
        currentPrintingId={entry.printing.state === "printing" ? entry.printing.printingId : undefined}
        counts={{
          counts: new Map([
            [`${id(1)}:nonfoil`, 3],
            [`${id(1)}:foil`, 2],
          ]),
          unassigned: 0,
        }}
        onSaveQuantity={onSaveQuantity}
        onClose={() => {}}
      />,
    ),
  );
  await flush();
  return onSaveQuantity;
}

const cards = () => [...container.querySelectorAll<HTMLElement>(".deck-printing-sheet-card")];
const button = (name: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  )!;

describe("deck printing changer", () => {
  it("renders the shared art plus Normal/Foil quantity tile and saves a quantity", async () => {
    stubFetch([option(1), option(1, "en", "foil"), option(2)]);
    const save = await open();
    expect(container.querySelector<HTMLElement>("[role=dialog]")?.getAttribute("aria-label")).toBe("Change printing");
    expect(document.activeElement).toBe(container.querySelector("input[type=search]"));
    expect(cards()).toHaveLength(2);
    const first = cards()[0]!;
    expect(first.querySelector("h3")?.textContent).toContain("Mixed Set · MIX");
    expect(first.querySelector<HTMLImageElement>(".deck-printing-sheet-art img")?.getAttribute("src")).toBe(
      `/api/images/${id(1)}/1/small`,
    );
    expect([...first.querySelectorAll(".deck-printing-sheet-finish strong")].map((label) => label.textContent)).toEqual(
      ["Regular", "Foil"],
    );
    expect([...first.querySelectorAll<HTMLInputElement>(".deck-printing-count")].map((input) => input.value)).toEqual([
      "3",
      "2",
    ]);
    expect(first.querySelectorAll("button")).toHaveLength(5);
    expect(first.querySelector(".deck-printing-collector")?.textContent).toBe("#1");
    expect(button("Decrease Regular MIX 2 quantity", cards()[1]!).style.visibility).toBe("hidden");
    expect(first.textContent).not.toMatch(/Use |Current/);
    expect(container.querySelector('[role="group"][aria-label="Printing finish"]')).toBeNull();
    expect(
      container.querySelector(".deck-printing-current, .deck-printing-sheet-toggle, .deck-printing-count-scope"),
    ).toBeNull();
    await act(async () => button("Increase Regular MIX 2 quantity", cards()[1]!).click());
    expect(save).not.toHaveBeenCalled();
    await act(async () => button("Close printing choices").click());
    expect(save).toHaveBeenCalledExactlyOnceWith(
      [
        expect.objectContaining({
          option: expect.objectContaining({ printingId: id(2), finish: "nonfoil" }),
          quantity: 1,
        }),
      ],
      expect.objectContaining({ printingId: id(1), finish: "nonfoil" }),
    );
  });

  it("shows Owned n per finish right after the price, only above zero", async () => {
    stubFetch(
      [option(1), option(1, "en", "foil"), option(2)],
      [countRow(id(1), "nonfoil", 3), countRow(id(1), "foil", 2)],
    );
    await open();
    const [first, second] = cards();
    const finishes = [...first!.querySelectorAll(".deck-printing-sheet-finish")];
    expect(finishes.map((finish) => finish.querySelector(".deck-printing-owned")?.textContent ?? null)).toEqual([
      "Owned 3",
      "Owned 2",
    ]);
    expect(finishes[0]!.querySelector(".deck-printing-price")?.nextElementSibling?.className).toBe(
      "deck-printing-owned",
    );
    expect(second!.querySelector(".deck-printing-owned")).toBeNull();
    expect(second!.textContent).not.toContain("Owned");
  });

  it("shows no Owned label when the counts read fails", async () => {
    stubFetch([option(1), option(1, "en", "foil")], null);
    await open();
    expect(container.querySelector(".deck-printing-owned")).toBeNull();
    expect(container.textContent).not.toContain("Owned");
  });

  it("puts printings in use first, then owned printings, and keeps that order after a plus press", async () => {
    stubFetch([option(1), option(2), option(3), option(4)], [countRow(id(3), "nonfoil", 1)]);
    await act(async () =>
      root.render(
        <DeckPrintingDialog
          entry={entry}
          currentPrintingId={id(1)}
          counts={{ counts: new Map([[`${id(4)}:nonfoil`, 1]]), unassigned: 0 }}
          onSaveQuantity={async () => "Printing quantity updated."}
          onClose={() => {}}
        />,
      ),
    );
    await flush();
    const order = () => cards().map((card) => card.dataset.printingId);
    expect(order()).toEqual([id(1), id(4), id(3), id(2)]);
    await act(async () => button("Increase Regular MIX 2 quantity").click());
    expect(order()).toEqual([id(1), id(4), id(3), id(2)]);
    expect(container.querySelector<HTMLInputElement>('[aria-label="Regular MIX 2 quantity"]')?.value).toBe("1");
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "4");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(order()).toEqual([id(4)]);
  });

  it("uses a minimum current count, batches a switch, and keeps failed drafts", async () => {
    stubFetch([option(1), option(1, "en", "foil")]);
    const save = vi.fn(async (_changes: { option: unknown; quantity: number }[]) => "Save failed");
    const close = vi.fn();
    await act(async () =>
      root.render(
        <DeckPrintingDialog
          entry={entry}
          currentPrintingId={id(1)}
          counts={{ counts: new Map(), unassigned: 1 }}
          unassignedQuantity={1}
          onSaveQuantity={save}
          onClose={close}
        />,
      ),
    );
    await flush();
    expect(container.querySelector<HTMLInputElement>('[aria-label="Regular MIX 1 quantity"]')?.value).toBe("1");
    await act(async () => button("Close printing choices").click());
    expect(save).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    await act(async () => {
      button("Increase Foil MIX 1 quantity").click();
      button("Decrease Regular MIX 1 quantity").click();
    });
    expect(save).not.toHaveBeenCalled();
    await act(async () => button("Close printing choices").click());
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ option: expect.objectContaining({ finish: "nonfoil" }), quantity: 0 }),
        expect.objectContaining({ option: expect.objectContaining({ finish: "foil" }), quantity: 1 }),
      ]),
    );
    expect(container.textContent).toContain("Save failed");
    expect(close).toHaveBeenCalledOnce();
  });

  it("labels and filters flavor-named printings while preserving ordinary choices", async () => {
    stubFetch([option(1), { ...option(2), flavorName: "Fixture Flavor" }]);
    await open();
    expect(cards()[1]?.querySelector("h3")?.textContent).toContain("Fixture Flavor");
    const search = container.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "fixture flavor");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]?.textContent).toContain("#2");
  });

  it("shows English printings only unless the setting is on, and keeps a current non-English printing", async () => {
    stubFetch([option(1), option(2, "ja")]);
    await open();
    expect(cards()).toHaveLength(1);
    expect(container.textContent).not.toContain("#2");

    window.localStorage.setItem(printingLanguageKey, "on");
    await act(async () =>
      root.render(
        <DeckPrintingDialog
          key="on"
          entry={entry}
          onSaveQuantity={async () => "Printing quantity updated."}
          onClose={() => {}}
        />,
      ),
    );
    await flush();
    expect(cards()).toHaveLength(2);
    expect(container.textContent).toContain("#2");
  });

  it("keeps the entry's own non-English printing listed while the setting is off", async () => {
    stubFetch([option(1), option(2, "ja")]);
    await act(async () =>
      root.render(
        <DeckPrintingDialog
          entry={entry}
          currentPrintingId={id(2)}
          currentFinish="nonfoil"
          onSaveQuantity={async () => "Printing quantity updated."}
          onClose={() => {}}
        />,
      ),
    );
    await flush();
    expect(cards()).toHaveLength(2);
    expect(container.textContent).toContain("#2");
  });
});
