// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionItem } from "../shared/types.js";
import { CollectionLotCorrectionDialog } from "./collection-lot-correction-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const collectionId = "11111111-1111-4111-8111-111111111111";
const lotId = "22222222-2222-4222-8222-222222222222";
const snapshotId = "33333333-3333-4333-8333-333333333333";
const item: CollectionItem = {
  lotId,
  oracleId: "44444444-4444-4444-8444-444444444444",
  cardName: "Fixture Card",
  setCode: "tst",
  collectorNumber: "1",
  printingId: "55555555-5555-4555-8555-555555555555",
  finish: "foil",
  condition: "near_mint",
  language: "ja",
  quantity: 3,
  signed: null,
  proxy: null,
  altered: null,
  misprint: null,
};
const printingOne = "55555555-5555-4555-8555-555555555555";
const printingTwo = "66666666-6666-4666-8666-666666666666";
const correction = {
  collectionId,
  previousSnapshotId: snapshotId,
  snapshotId: "77777777-7777-4777-8777-777777777777",
  replacedLotId: lotId,
  lotId: "88888888-8888-4888-8888-888888888888",
  printingId: printingTwo,
  finish: "nonfoil",
};

function variant(
  printingId: string,
  finish: string,
  collectorNumber: string,
  language = "en",
  setName = "Test Set",
  extra: Record<string, unknown> = {},
) {
  return {
    printingId,
    canonicalName: "Fixture Card",
    setCode: "TST",
    setName,
    collectorNumber,
    language,
    finish,
    eligible: true,
    images: [
      {
        faceIndex: -1,
        normalUri: { state: "known", value: "https://cards.scryfall.io/normal/fixture.jpg" },
        smallUri: { state: "known", value: "https://cards.scryfall.io/small/fixture.jpg" },
      },
    ],
    ...extra,
  };
}

function printings(
  variants: unknown[] = [
    variant(printingOne, "foil", "1", "ja"),
    variant(printingTwo, "nonfoil", "2"),
    variant(printingTwo, "foil", "2"),
  ],
) {
  return { state: "resolved", variants };
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn<(url: string, options?: RequestInit) => Promise<Response>>>;
const onClose = vi.fn();
const onSaved = vi.fn();
const json = (value: unknown, status = 200) => Response.json(value, { status });

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  fetchMock = vi.fn((url: string) => {
    if (url.startsWith("/api/collection/printing-counts")) return Promise.resolve(json({ counts: [] }));
    return Promise.reject(new Error(`Unexpected request ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function open(body: unknown = printings(), itemOverride: CollectionItem = item, counts?: unknown[] | null) {
  fetchMock.mockResolvedValueOnce(json(body));
  if (counts === null) fetchMock.mockResolvedValueOnce(json({ error: "Unavailable" }, 503));
  else if (counts !== undefined) fetchMock.mockResolvedValueOnce(json({ counts }));
  await act(async () => {
    root.render(
      <CollectionLotCorrectionDialog
        collectionId={collectionId}
        item={itemOverride}
        expectedActiveSnapshotId={snapshotId}
        writeToken="current-token"
        trigger={null}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );
  });
}

function correctionBody() {
  const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/correction"));
  if (!call) throw new Error("Missing correction request");
  return JSON.parse(String(call[1]?.body));
}

function countRow(printingId: string, finish: string, quantity: number) {
  return {
    printingId,
    finish,
    quantity,
    holders: [{ kind: "binder", collectionId, displayName: "Binder", quantity }],
  };
}

function changePrintingButton() {
  const element = container.querySelector<HTMLButtonElement>(".collection-lot-correction-printing");
  if (!element) throw new Error("Missing Change printing button");
  return element;
}

function printingButton(collector: string) {
  const element = [...container.querySelectorAll(".collection-lot-correction-grid .card-view-tile button")].find(
    (candidate) => candidate.getAttribute("aria-label")?.includes(`#${collector},`),
  );
  if (!element) throw new Error(`Missing printing ${collector}`);
  return element as HTMLButtonElement;
}

function finishButtons() {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Finish"] button')];
}

function finishButton(label: string) {
  const element = finishButtons().find((candidate) => candidate.textContent === label);
  if (!element) throw new Error(`Missing finish ${label}`);
  return element;
}

function art() {
  return container.querySelector<HTMLImageElement>(".collection-lot-correction-art img");
}

function artFrame() {
  return container.querySelector<HTMLElement>(".collection-lot-correction-art");
}

function checkbox(label: string) {
  const element = [...container.querySelectorAll(".collection-lot-correction-marks label")]
    .find((candidate) => candidate.textContent?.trim() === label)
    ?.querySelector("input");
  if (!element) throw new Error(`Missing checkbox ${label}`);
  return element as HTMLInputElement;
}

function field(label: string) {
  const labelElement = [...container.querySelectorAll("label")].find((candidate) =>
    candidate.textContent?.startsWith(label),
  );
  if (!labelElement) throw new Error(`Missing field ${label}`);
  const id = labelElement.getAttribute("for");
  const element = id ? document.getElementById(id) : labelElement.querySelector("input, select");
  if (!element) throw new Error(`Missing control ${label}`);
  return element as HTMLInputElement | HTMLSelectElement;
}

describe("collection lot correction dialog", () => {
  it("selects two printings in a row, keeps the list open, updates the picture, keeps focus and filter text, limits finishes, saves once and reports the result", async () => {
    await open();
    expect(container.textContent).toContain("Edit card");
    expect(container.querySelector("h2")?.textContent).toBe("Fixture Card");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `/api/cards/printings?oracleId=${encodeURIComponent(item.oracleId!)}&scope=oracle`,
    );
    // The current printing/finish is selected before the user changes it.
    const change = changePrintingButton();
    expect(change.getAttribute("aria-expanded")).toBe("false");
    expect(change.textContent).toContain("TST #1 · Japanese");
    expect(change.textContent).toContain("Change printing");
    expect(container.querySelector(".collection-lot-correction-grid")).toBeNull();
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingOne}/-1/normal`);
    expect(container.querySelector(".collection-lot-correction-print-meta")?.textContent).toBe("TST #1");
    expect(container.querySelector(".collection-lot-correction-current-price")).toBeNull();
    expect(finishButton("Foil").getAttribute("aria-pressed")).toBe("true");

    await act(async () => change.click());
    expect(change.getAttribute("aria-expanded")).toBe("true");
    expect(change.textContent).toContain("Close list");
    expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
    const filterInput = container.querySelector<HTMLInputElement>(".deck-printing-picker-filter input")!;
    expect(document.activeElement).toBe(filterInput);
    expect(printingButton("1").getAttribute("aria-pressed")).toBe("true");
    expect(printingButton("1").getAttribute("aria-label")).toBe("Test Set #1, Japanese");
    expect(printingButton("2").getAttribute("aria-label")).toBe("Test Set #2, English");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filterInput, "TST");
      filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(filterInput.value).toBe("TST");

    const tileOne = printingButton("1");
    tileOne.focus();
    await act(async () => tileOne.click());
    expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
    expect(change.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(tileOne);
    expect(filterInput.value).toBe("TST");
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingOne}/-1/normal`);
    expect(container.querySelector(".collection-lot-correction-print-meta")?.textContent).toBe("TST #1");

    const tileTwo = printingButton("2");
    tileTwo.focus();
    await act(async () => tileTwo.click());
    expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
    expect(change.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(tileTwo);
    expect(filterInput.value).toBe("TST");
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingTwo}/-1/normal`);
    expect(container.querySelector(".collection-lot-correction-print-meta")?.textContent).toBe("TST #2");
    expect(change.textContent).toContain("TST #2 · English");
    expect(change.textContent).toContain("Close list");
    expect(finishButtons().map((button) => button.textContent)).toEqual(["Regular", "Foil"]);
    await act(async () => change.click());
    expect(change.getAttribute("aria-expanded")).toBe("false");
    expect(change.textContent).toContain("Change printing");
    expect(container.querySelector(".collection-lot-correction-grid")).toBeNull();
    await act(async () => finishButton("Regular").click());

    fetchMock.mockResolvedValueOnce(json(correction));
    await act(async () => {
      const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!;
      save.click();
      save.click();
    });
    expect(
      fetchMock.mock.calls
        .map(([url]) => url)
        .filter((url) => !String(url).startsWith("/api/collection/printing-counts")),
    ).toEqual([
      `/api/cards/printings?oracleId=${encodeURIComponent(item.oracleId!)}&scope=oracle`,
      `/api/collection/named/collections/${collectionId}/lots/${lotId}/correction`,
    ]);
    expect(correctionBody()).toEqual({
      printingId: printingTwo,
      finish: "nonfoil",
      expectedActiveSnapshotId: snapshotId,
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(correction);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("sends only the edited details and refuses an invalid quantity before any write", async () => {
    await open(printings(), { ...item, signed: true, proxy: null, altered: false, misprint: null });
    const set = async (label: string, value: string) =>
      act(async () => {
        const element = field(label);
        const proto = element.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
        element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      });
    const save = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!;
    await set("Quantity", "0");
    await act(async () => save().click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Quantity");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/correction"))).toBe(false);

    await set("Quantity", "1");
    await set("Condition", "poor");
    await set("Language", "en");
    await set("Purchase price", "");
    // Checking an unknown mark sends true; unchecking a stored true sends false.
    await act(async () => checkbox("Proxy").click());
    await act(async () => checkbox("Signed").click());
    // Altered (stored false) and Misprint (unknown) stay untouched and are never sent.
    fetchMock.mockResolvedValueOnce(json(correction));
    await act(async () => save().click());
    expect(correctionBody()).toEqual({
      printingId: printingOne,
      finish: "foil",
      expectedActiveSnapshotId: snapshotId,
      quantity: 1,
      condition: "poor",
      language: "en",
      proxy: true,
      signed: false,
    });
  });

  const saveButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!;
  const setQuantity = (value: string) =>
    act(async () => {
      const input = container.querySelector<HTMLInputElement>('input[type="number"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const digital = (printingId: string, finish: string, collectorNumber: string) => ({
    ...variant(printingId, finish, collectorNumber),
    eligible: false,
  });

  it("keeps a digital copy's own printing and finish on a quantity edit", async () => {
    await open(
      printings([
        variant(printingTwo, "nonfoil", "233"),
        digital(printingOne, "nonfoil", "4"),
        digital(printingOne, "foil", "4"),
        digital("99999999-9999-4999-8999-999999999999", "foil", "5"),
      ]),
    );
    const change = changePrintingButton();
    expect(change.textContent).toContain("TST #4 · English");
    await act(async () => change.click());
    expect(printingButton("4").getAttribute("aria-pressed")).toBe("true");
    expect(finishButton("Foil").getAttribute("aria-pressed")).toBe("true");
    // Another digital printing is not offered beside a paper one.
    expect(() => printingButton("5")).toThrow(/Missing printing/);
    await act(async () => printingButton("4").click());
    await setQuantity("2");
    fetchMock.mockResolvedValueOnce(json(correction));
    await act(async () => saveButton().click());
    expect(correctionBody()).toEqual({
      printingId: printingOne,
      finish: "foil",
      expectedActiveSnapshotId: snapshotId,
      quantity: 2,
    });
  });

  it.each([
    ["the printing is missing", [variant(printingTwo, "foil", "2")], item, "not in the list"],
    [
      "only another finish is listed",
      [variant(printingOne, "nonfoil", "1"), variant(printingTwo, "foil", "2")],
      item,
      "not in the list",
    ],
    [
      "a digital-only copy has no printing",
      [digital(printingTwo, "foil", "2")],
      { ...item, printingId: undefined, finish: undefined },
      "has no printing",
    ],
  ])(
    "preselects nothing, starts with the list open and leaves Save off when %s",
    async (_case, variants, copy, reason) => {
      await open(printings(variants), copy as CollectionItem);
      const change = changePrintingButton();
      expect(change.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
      expect(container.querySelector('.collection-lot-correction-grid [aria-pressed="true"]')).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toContain(reason);
      expect(saveButton().disabled).toBe(true);
      const tile = printingButton("2");
      tile.focus();
      await act(async () => tile.click());
      expect(change.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
      expect(document.activeElement).toBe(tile);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(saveButton().disabled).toBe(false);
    },
  );

  it("closes only itself on Escape, returns focus, and closes nothing during a save", async () => {
    const closeParent = vi.fn();
    const trigger = document.createElement("button");
    document.body.append(trigger);
    const render = (shown: boolean) =>
      act(async () => {
        root.render(
          <dialog onCancel={closeParent}>
            {shown && (
              <CollectionLotCorrectionDialog
                collectionId={collectionId}
                item={item}
                expectedActiveSnapshotId={snapshotId}
                writeToken="current-token"
                trigger={trigger}
                onClose={onClose}
                onSaved={onSaved}
              />
            )}
          </dialog>,
        );
      });
    fetchMock.mockResolvedValueOnce(json(printings()));
    await render(true);
    const dialog = container.querySelector(".collection-lot-correction")!;
    const cancelEvent = () => act(async () => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));

    let finishSave!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (finishSave = resolve)));
    await act(async () => saveButton().click());
    expect(dialog.contains(document.activeElement)).toBe(true);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => document.activeElement!.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    await cancelEvent();
    expect(onClose).not.toHaveBeenCalled();
    expect(closeParent).not.toHaveBeenCalled();
    await act(async () => finishSave(json({ error: "Refused" }, 409)));

    await cancelEvent();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(closeParent).not.toHaveBeenCalled();
    await render(false);
    await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("still closes on Escape while the printing list is open", async () => {
    await open();
    await act(async () => changePrintingButton().click());
    expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
    const dialog = container.querySelector(".collection-lot-correction")!;
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => document.activeElement!.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(false);
    await act(async () => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows only the selected printing's supported finishes", async () => {
    await open(printings([variant(printingOne, "foil", "1", "ja"), variant(printingTwo, "nonfoil", "2")]));
    await act(async () => changePrintingButton().click());
    await act(async () => printingButton("2").click());
    expect(finishButtons().map((button) => button.textContent)).toEqual(["Regular"]);
    expect(() => finishButton("Foil")).toThrow(/Missing finish/);
  });

  it("shows stored true marks checked and false or unknown marks unchecked", async () => {
    await open(printings(), { ...item, proxy: true, signed: false, altered: null, misprint: true });
    expect(checkbox("Proxy").checked).toBe(true);
    expect(checkbox("Signed").checked).toBe(false);
    expect(checkbox("Altered").checked).toBe(false);
    expect(checkbox("Misprint").checked).toBe(true);
  });

  it("sends no mark when an unknown mark is left untouched", async () => {
    await open(printings(), { ...item, proxy: null, signed: null, altered: null, misprint: null });
    fetchMock.mockResolvedValueOnce(json(correction));
    await act(async () => saveButton().click());
    expect(correctionBody()).toEqual({
      printingId: printingOne,
      finish: "foil",
      expectedActiveSnapshotId: snapshotId,
    });
  });

  it("steps quantity with minus and plus, clamps at 1 and still accepts typing", async () => {
    await open();
    const input = () => container.querySelector<HTMLInputElement>('input[type="number"]')!;
    const press = (label: string) =>
      act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    expect(input().value).toBe("3");
    await press("Decrease");
    expect(input().value).toBe("2");
    await press("Decrease");
    expect(input().value).toBe("1");
    await press("Decrease");
    expect(input().value).toBe("1");
    await press("Increase");
    expect(input().value).toBe("2");
    await setQuantity("5");
    expect(input().value).toBe("5");
    await press("Decrease");
    expect(input().value).toBe("4");
  });

  it("shows the chosen printing picture with set, number and the price of the chosen printing and finish", async () => {
    const priced = (amount?: string) =>
      amount
        ? { comparisonPrice: { state: "known", amount, currency: "USD", observedAt: "2026-01-01T00:00:00Z" } }
        : {};
    await open(
      printings([
        variant(printingOne, "foil", "1", "ja", "Test Set", priced("12.34")),
        variant(printingOne, "nonfoil", "1", "ja", "Test Set", priced("3.25")),
        variant(printingTwo, "foil", "2", "en", "Test Set", priced("5.00")),
        variant(printingTwo, "nonfoil", "2", "en", "Test Set"),
      ]),
      {
        ...item,
        comparisonPrice: { state: "known", amount: "12.34", currency: "USD", observedAt: "2026-01-01T00:00:00Z" },
      },
    );
    const price = () => container.querySelector(".collection-lot-correction-current-price")?.textContent ?? null;
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingOne}/-1/normal`);
    expect(container.querySelector(".collection-lot-correction-print-meta")?.textContent).toBe("TST #1");
    expect(price()).toBe("$12.34");
    await act(async () => finishButton("Regular").click());
    expect(price()).toBe("$3.25");
    await act(async () => changePrintingButton().click());
    await act(async () => printingButton("2").click());
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingTwo}/-1/normal`);
    expect(container.querySelector(".collection-lot-correction-print-meta")?.textContent).toBe("TST #2");
    expect(price()).toBeNull();
    await act(async () => finishButton("Foil").click());
    expect(price()).toBe("$5.00");
  });

  it("uses /normal for a sharp picture and /small when the sharp picture is missing", async () => {
    const smallOnly = {
      ...variant(printingTwo, "nonfoil", "2"),
      images: [
        {
          faceIndex: -1,
          normalUri: { state: "unknown", reason: "not-provided" },
          smallUri: { state: "known", value: "https://cards.scryfall.io/small/fixture.jpg" },
        },
      ],
    };
    await open(printings([variant(printingOne, "foil", "1"), smallOnly]));
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingOne}/-1/normal`);
    await act(async () => changePrintingButton().click());
    await act(async () => printingButton("2").click());
    expect(art()?.getAttribute("src")).toBe(`/api/images/${printingTwo}/-1/small`);
  });

  it("shows the finish overlay for the chosen printing and finish", async () => {
    await open(
      printings([
        variant(printingOne, "nonfoil", "1"),
        variant(printingOne, "foil", "1"),
        variant(printingOne, "etched", "1"),
        variant(printingTwo, "nonfoil", "2"),
      ]),
      { ...item, finish: "foil" },
    );
    expect(artFrame()?.querySelector(".foil-sheen-overlay")).not.toBeNull();
    expect(artFrame()?.querySelector(".etched-overlay")).toBeNull();
    await act(async () => finishButton("Etched").click());
    expect(artFrame()?.querySelector(".etched-overlay")).not.toBeNull();
    expect(artFrame()?.querySelector(".foil-sheen-overlay")).toBeNull();
    await act(async () => finishButton("Regular").click());
    expect(artFrame()?.querySelector(".foil-sheen-overlay")).toBeNull();
    expect(artFrame()?.querySelector(".etched-overlay")).toBeNull();
    await act(async () => finishButton("Foil").click());
    expect(artFrame()?.querySelector(".foil-sheen-overlay")).not.toBeNull();
    await act(async () => changePrintingButton().click());
    await act(async () => printingButton("2").click());
    expect(artFrame()?.querySelector(".foil-sheen-overlay")).toBeNull();
    expect(artFrame()?.querySelector(".etched-overlay")).toBeNull();
  });

  it("shows LowResMark for a low-resolution scan and the failed-picture state on error", async () => {
    const lowres = {
      ...variant(printingOne, "foil", "1"),
      images: [
        {
          faceIndex: -1,
          status: "lowres",
          normalUri: { state: "known", value: "https://cards.scryfall.io/normal/fixture.jpg" },
          smallUri: { state: "known", value: "https://cards.scryfall.io/small/fixture.jpg" },
        },
      ],
    };
    await open(printings([lowres]));
    expect(container.querySelector(".low-res-mark")).not.toBeNull();
    await act(async () => art()!.dispatchEvent(new Event("error", { bubbles: true })));
    expect(artFrame()?.textContent).toContain("Picture unavailable");
    expect(artFrame()?.querySelector(".foil-sheen-overlay")).toBeNull();
    expect(container.querySelector(".low-res-mark")).toBeNull();
  });

  it("closes the list with the button and starts closed when Edit opens again", async () => {
    await open();
    const change = changePrintingButton();
    await act(async () => change.click());
    expect(container.querySelector(".collection-lot-correction-grid")).not.toBeNull();
    expect(change.textContent).toContain("Close list");
    await act(async () => change.click());
    expect(change.getAttribute("aria-expanded")).toBe("false");
    expect(change.textContent).toContain("Change printing");
    expect(container.querySelector(".collection-lot-correction-grid")).toBeNull();
    await act(async () => root.render(null));
    await open();
    expect(changePrintingButton().getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".collection-lot-correction-grid")).toBeNull();
  });

  it("shows tile labels, language-only-when-not-English, Current text and known price", async () => {
    const priced = {
      ...variant(printingTwo, "nonfoil", "2", "en", "Alpha Set"),
      comparisonPrice: { state: "known", amount: "2.50", currency: "USD" },
    };
    await open(
      printings([
        variant(printingOne, "foil", "1", "ja", "Test Set"),
        priced,
        variant(printingTwo, "foil", "2", "en", "Alpha Set"),
      ]),
    );
    await act(async () => changePrintingButton().click());
    expect(printingButton("1").getAttribute("aria-label")).toBe("Test Set #1, Japanese");
    expect(printingButton("2").getAttribute("aria-label")).toBe("Alpha Set #2, English");
    const captionFor = (collector: string) =>
      [...container.querySelectorAll(".collection-lot-correction-grid .card-view-tile")]
        .find((tile) => tile.querySelector("button")?.getAttribute("aria-label")?.includes(`#${collector},`))!
        .querySelector(".card-view-caption")!;
    const currentTile = captionFor("1");
    expect(currentTile.querySelector("b")?.textContent).toBe("TST");
    expect(currentTile.textContent).toContain("#1");
    expect(currentTile.textContent).toContain("Japanese");
    expect(currentTile.textContent).toContain("Current");
    expect(currentTile.textContent).not.toContain("English");
    expect(currentTile.querySelector("em")).toBeNull();
    const otherTile = captionFor("2");
    expect(otherTile.textContent).not.toContain("English");
    expect(otherTile.textContent).not.toContain("Current");
    expect(otherTile.querySelector("em")?.textContent).toBe("$2.50");
  });

  it("shows the owned badge and owned label per printing over all finishes", async () => {
    await open(printings(), item, [countRow(printingOne, "nonfoil", 2), countRow(printingOne, "foil", 1)]);
    await act(async () => changePrintingButton().click());
    expect(printingButton("1").getAttribute("aria-label")).toBe("Test Set #1, Japanese, 3 owned");
    expect(printingButton("2").getAttribute("aria-label")).toBe("Test Set #2, English");
    const tile = (collector: string) =>
      [...container.querySelectorAll(".collection-lot-correction-grid .card-view-tile")].find((element) =>
        element.querySelector("button")?.getAttribute("aria-label")?.includes(`#${collector},`),
      )!;
    expect(tile("1").querySelector(".card-view-chip")?.textContent).toBe("3");
    expect(tile("2").querySelector(".card-view-chip")).toBeNull();
  });

  it("shows no owned badge when the counts read fails", async () => {
    await open(printings(), item, null);
    await act(async () => changePrintingButton().click());
    expect(printingButton("1").getAttribute("aria-label")).toBe("Test Set #1, Japanese");
    expect(container.querySelector(".collection-lot-correction-grid .card-view-chip")).toBeNull();
  });

  it("puts the saved printing first, then owned printings, and keeps that order after choosing another", async () => {
    const third = "77777777-7777-4777-8777-777777777777";
    await open(
      printings([
        variant(third, "nonfoil", "3"),
        variant(printingTwo, "nonfoil", "2"),
        variant(printingOne, "foil", "1", "ja"),
      ]),
      item,
      [countRow(printingTwo, "nonfoil", 2)],
    );
    await act(async () => changePrintingButton().click());
    const labels = () =>
      [...container.querySelectorAll(".collection-lot-correction-grid .card-view-tile button")].map((button) =>
        button.getAttribute("aria-label"),
      );
    expect(labels()).toEqual(["Test Set #1, Japanese", "Test Set #2, English, 2 owned", "Test Set #3, English"]);
    await act(async () => printingButton("3").click());
    expect(labels()).toEqual(["Test Set #1, Japanese", "Test Set #2, English, 2 owned", "Test Set #3, English"]);
    expect(printingButton("3").getAttribute("aria-pressed")).toBe("true");
    const input = container.querySelector<HTMLInputElement>(".deck-printing-picker-filter input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "3");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(labels()).toEqual(["Test Set #3, English"]);
  });

  it("filters by set name as well as set code, number and language", async () => {
    await open(
      printings([
        variant(printingOne, "foil", "1", "ja", "Test Set"),
        variant(printingTwo, "nonfoil", "2", "en", "Alpha Set"),
      ]),
    );
    await act(async () => changePrintingButton().click());
    const input = container.querySelector<HTMLInputElement>(".deck-printing-picker-filter input")!;
    const search = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const labels = () =>
      [...container.querySelectorAll(".collection-lot-correction-grid .card-view-tile button")].map((button) =>
        button.getAttribute("aria-label"),
      );
    await search("Alpha Set");
    expect(labels()).toEqual(["Alpha Set #2, English"]);
    await search("ja");
    expect(labels()).toEqual(["Test Set #1, Japanese"]);
    await search("missing");
    expect(container.querySelector(".collection-lot-correction-grid")?.textContent).toContain(
      "No printings of this card match the filter.",
    );
  });

  it("reports a refused save without closing or reporting success", async () => {
    await open();
    fetchMock.mockResolvedValueOnce(
      json({ error: "Collection source changed since preview", code: "stale-source-head" }, 409),
    );
    await act(async () => {
      const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!;
      save.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("changed since preview");
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
