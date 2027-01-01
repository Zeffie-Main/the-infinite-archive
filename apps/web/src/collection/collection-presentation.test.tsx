// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionItem } from "../shared/types.js";
import { CollectionCard, CollectionImagePreview } from "./collection-presentation.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};

let container: HTMLDivElement;
let root: Root;

function item(overrides: Partial<CollectionItem> = {}): CollectionItem {
  return {
    lotId: "40000000-0000-4000-8000-000000000001",
    cardName: "The Great Henge",
    displayName: "The Banyan Tree",
    setCode: "tle",
    setName: "The Lost Caverns of Ixalan",
    collectorNumber: "41",
    finish: "nonfoil",
    condition: "near_mint",
    language: "en",
    quantity: 1,
    printingId: "20000000-0000-4000-8000-000000000041",
    signed: null,
    proxy: null,
    altered: null,
    misprint: null,
    ...overrides,
  };
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("grouped binder tiles (#2063)", () => {
  it("shows the dearest printing with its own price, the versions and every copy", async () => {
    await act(() =>
      root.render(
        <CollectionCard
          item={item({
            imageUri: "/api/images/fixture/normal",
            finish: "foil",
            comparisonPrice: { state: "known", amount: "9.50", currency: "USD", observedAt: "2026-12-24T00:00:00Z" },
            group: { lots: 2, versions: 2, quantity: 3, pricedQuantity: 2, value: "12.50" },
          })}
          view="grid"
          writeToken=""
          onPreview={() => {}}
        />,
      ),
    );
    expect(container.querySelector(".collection-quantity")?.textContent).toBe("×3");
    const price = container.querySelector<HTMLElement>(".collection-current-price")!;
    expect(price.textContent).toBe("$9.50");
    expect(container.textContent).not.toContain("$12.50");
    expect(container.textContent).toContain("The Lost Caverns of Ixalan (TLE)");
    expect(container.textContent).toContain("#41 · Foil");
    // More versions show at a glance: a tag, and other cards behind the picture.
    expect(container.querySelector(".card-version-tag")?.textContent).toBe("2 versions");
    expect(container.querySelector(".collection-card--pile")).not.toBeNull();
    // Copies can differ in language and condition, so the tile names neither.
    expect(container.textContent).not.toMatch(/English|Near mint|Language|Condition/i);
    expect(container.querySelector(".foil-sheen-overlay")).not.toBeNull();
  });

  it("marks no other versions when every entry is the same printing and finish", async () => {
    await act(() =>
      root.render(
        <CollectionCard
          item={item({
            imageUri: "/api/images/fixture/normal",
            finish: "foil",
            comparisonPrice: { state: "known", amount: "2.50", currency: "USD", observedAt: "2026-12-24T00:00:00Z" },
            group: { lots: 2, versions: 1, quantity: 2, pricedQuantity: 2, value: "5.00" },
          })}
          view="grid"
          writeToken=""
          onPreview={() => {}}
        />,
      ),
    );
    expect(container.querySelector(".collection-quantity")?.textContent).toBe("×2");
    expect(container.querySelector(".collection-current-price")?.textContent).toBe("$2.50");
    expect(container.textContent).toContain("The Lost Caverns of Ixalan (TLE)");
    expect(container.textContent).toContain("#41 · Foil");
    expect(container.querySelector(".card-version-tag")).toBeNull();
    expect(container.querySelector(".collection-card--pile")).toBeNull();
    expect(container.querySelector("h3 .set-icon")).not.toBeNull();
    expect(container.querySelector(".foil-sheen-overlay")).not.toBeNull();
  });
});

describe("flavor-named collection rows (#760)", () => {
  it("shows the flavor name first with the Oracle name as secondary text", () => {
    act(() => root.render(<CollectionCard item={item()} view="grid" writeToken="" onPreview={() => {}} />));

    const heading = container.querySelector("h3");
    expect(heading?.textContent).toContain("The Banyan Tree");
    expect(container.querySelector(".secondary-card-name")?.textContent).toBe("The Great Henge");
  });

  it("shows only the Oracle name for a printing without a flavor name", () => {
    act(() =>
      root.render(
        <CollectionCard
          item={item({ cardName: "The Crab Fixture", displayName: undefined })}
          view="grid"
          writeToken=""
          onPreview={() => {}}
        />,
      ),
    );

    expect(container.querySelector("h3")?.textContent).toContain("The Crab Fixture");
    expect(container.querySelector(".secondary-card-name")).toBeNull();
  });
});

describe("binder card view", () => {
  const collectionId = "11111111-1111-4111-8111-111111111111";
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const firstLot = item({
    lotId: "22222222-2222-4222-8222-222222222221",
    oracleId: "44444444-4444-4444-8444-444444444441",
    cardName: "A Good Day to Pie",
    displayName: undefined,
    setName: "Test set",
    setCode: "tst",
    collectorNumber: "1",
    printingId: "55555555-5555-4555-8555-555555555551",
  });
  const secondLot = item({
    lotId: "22222222-2222-4222-8222-222222222222",
    oracleId: "44444444-4444-4444-8444-444444444442",
    cardName: "A Killer Among Us",
    displayName: undefined,
    setName: "Test set",
    setCode: "tst",
    collectorNumber: "2",
    printingId: "55555555-5555-4555-8555-555555555552",
  });

  const textUnknown = { state: "unknown", reason: "unresolved" };
  const textFace = (faceIndex = 0) => ({
    faceIndex,
    oracleText: { state: "known", value: "Fixture oracle text." },
    printedText: textUnknown,
    flavorText: textUnknown,
    oracleSource: textUnknown,
    printingSource: textUnknown,
  });
  const pickerOption = (lot: CollectionItem, extra: Record<string, unknown> = {}) => ({
    printingId: lot.printingId,
    canonicalName: lot.cardName,
    setCode: lot.setCode ?? "tst",
    setName: lot.setName ?? "Test set",
    collectorNumber: lot.collectorNumber ?? "1",
    language: lot.language ?? "en",
    finish: lot.finish ?? "nonfoil",
    eligible: true,
    platforms: ["paper"],
    versionKind: "paper",
    images: [
      {
        faceIndex: 0,
        status: "highres_scan",
        normalUri: { state: "known", value: "https://cards.scryfall.io/normal/fixture.jpg" },
        smallUri: { state: "known", value: "https://cards.scryfall.io/small/fixture.jpg" },
      },
    ],
    ...extra,
  });
  const pickerBody = (lot: CollectionItem, variants?: unknown[], extra: Record<string, unknown> = {}) => ({
    state: "resolved",
    faces: [
      {
        faceIndex: 0,
        name: lot.cardName,
        manaCost: "{1}{U}",
        typeLine: "Creature — Human",
        power: "1",
        toughness: "1",
        loyalty: null,
        defense: null,
        oracleText: "Fixture oracle text.",
      },
    ],
    variants: variants ?? [pickerOption(lot)],
    ...extra,
  });
  const printingBody = (lot: CollectionItem, variantExtra: Record<string, unknown> = {}) => ({
    state: "resolved",
    card: {
      oracleId: lot.oracleId,
      canonicalName: lot.cardName,
      platforms: ["paper"],
      versionKind: "paper",
    },
    filters: {
      comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
      asOf: "2026-01-01",
    },
    variants: [
      {
        ...pickerOption(lot),
        printedName: lot.cardName,
        rarity: { state: "known", value: "common" },
        releasedAt: { state: "known", value: "2026-01-01" },
        games: ["paper"],
        exclusionReasons: [],
        observations: [],
        textFaces: [textFace(0)],
        comparisonPrice: { state: "missing" },
        isResolvedPrinting: true,
        ...variantExtra,
      },
    ],
    coverage: {
      totalPrintings: 1,
      totalVariants: 1,
      eligibleVariants: 1,
      knownComparisonPrices: 0,
      unknownComparisonPrices: 0,
      missingComparisonPrices: 1,
      conflictingObservations: 0,
      providers: [],
    },
  });

  let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;
  const json = (value: unknown, status = 200) => Response.json(value, { status });

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url, "http://127.0.0.1");
      if (parsed.pathname === "/api/cards/printing-picker") {
        const oracle = parsed.searchParams.get("oracleId");
        const lot = [firstLot, secondLot].find((candidate) => candidate.oracleId === oracle);
        if (lot) return json(pickerBody(lot));
        return json({ error: "Unknown card" }, 404);
      }
      if (parsed.pathname === "/api/collection/printing-counts") return json({ counts: [] });
      if (parsed.pathname === "/api/cards/printings") {
        if (parsed.searchParams.get("scope") === "oracle") {
          const oracle = parsed.searchParams.get("oracleId");
          const lot = [firstLot, secondLot].find((candidate) => candidate.oracleId === oracle);
          if (lot) return json(pickerBody(lot));
        }
        return Response.json({ error: "Printing not found" }, { status: 404 });
      }
      return Response.json({ error: `Unexpected request ${url}` }, { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderPreview(
    options: {
      items?: CollectionItem[];
      initialIndex?: number;
      writeToken?: string;
      collectionId?: string;
      expectedActiveSnapshotId?: string;
      onCorrected?: () => void;
      onNavigate?: (lotId: string) => void;
    } = {},
  ) {
    const onNavigate = options.onNavigate ?? vi.fn();
    await act(async () => {
      root.render(
        <CollectionImagePreview
          items={options.items ?? [firstLot, secondLot]}
          initialIndex={options.initialIndex ?? 0}
          onClose={() => {}}
          onNavigate={onNavigate}
          writeToken={options.writeToken ?? "current-token"}
          collectionId={options.collectionId ?? collectionId}
          expectedActiveSnapshotId={options.expectedActiveSnapshotId ?? snapshotId}
          onCorrected={options.onCorrected ?? (() => {})}
        />,
      );
    });
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));
    return { onNavigate };
  }

  function button(label: string) {
    const element = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
    if (!element) throw new Error(`Missing button ${label}`);
    return element as HTMLButtonElement;
  }

  function buttonNamed(label: string) {
    const element = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.getAttribute("aria-label") === label,
    );
    if (!element) throw new Error(`Missing button named ${label}`);
    return element as HTMLButtonElement;
  }

  function field(label: string) {
    const element = [...container.querySelectorAll("label")].find((candidate) =>
      candidate.textContent?.startsWith(label),
    );
    const id = element?.getAttribute("for");
    const input = id ? document.getElementById(id) : element?.querySelector("input");
    if (!input) throw new Error(`Missing field ${label}`);
    return input as HTMLInputElement;
  }

  function headingText() {
    return container.querySelector(".sheet.card-view h2")?.textContent ?? "";
  }

  it("labels a digital printing and won't add it to a paper deck (#463)", async () => {
    const arena = { platforms: ["arena"], versionKind: "digital-only" };
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, "http://127.0.0.1");
      if (parsed.pathname === "/api/cards/printing-picker") {
        return json(pickerBody(firstLot, [pickerOption(firstLot, arena)], arena));
      }
      if (parsed.pathname === "/api/collection/printing-counts") return json({ counts: [] });
      return Response.json({ error: "Printing not found" }, { status: 404 });
    });
    await renderPreview();
    expect([...container.querySelectorAll(".card-view-printing .tag")].map((tag) => tag.textContent)).toEqual([
      "Arena",
    ]);
    expect(button("Add to deck").disabled).toBe(true);
    expect(
      [...container.querySelectorAll("button")].some((candidate) => candidate.textContent === "Add to wishlist"),
    ).toBe(false);
    expect(container.textContent).toContain(
      "This printing is only on Arena, so it can't go in a paper deck or wishlist.",
    );
  });

  it("shows no printings grid and puts this lot's condition, copies and paid price under the printing line", async () => {
    const lot = item({
      ...firstLot,
      quantity: 2,
      condition: "lightly_played",
      purchasePriceAmount: "3.50",
      purchasePriceCurrency: "USD",
      comparisonPrice: { state: "known", amount: "2.5", currency: "USD", observedAt: "2026-01-01T00:00:00Z" },
    });
    await renderPreview({ items: [lot] });
    const viewer = container.querySelector("dialog.card-view")!;
    expect(viewer.className).toContain("card-view--single");
    expect(container.querySelector(".card-view-printings")).toBeNull();
    expect(container.querySelector(".card-view-finishes")).toBeNull();
    expect(container.querySelector('select[aria-label="Language"]')).toBeNull();
    expect(container.querySelector(".card-view-printing")?.textContent).toContain("Test set");
    expect(container.querySelector(".card-view-number")?.textContent).toBe("#1 · Regular · English");
    expect(container.querySelector(".card-view-printing strong")?.textContent).toBe("$2.50");
    expect(container.querySelector(".card-view-lot")?.textContent).toContain("2 copies · Lightly played");
    expect(container.querySelector(".card-view-lot")?.textContent).toContain("Paid $3.50");
    expect(container.textContent).not.toContain("Collection printing");
    expect(container.textContent).not.toContain("Deck requirement");
    expect(container.textContent).not.toContain("Binder card");
    expect(container.textContent).not.toContain("Source details");
    expect(container.querySelector(".card-view-step")).toBeNull();
  });

  it("leaves out the paid span when the lot has no purchase price", async () => {
    const lot = item({
      ...firstLot,
      purchasePriceAmount: undefined,
      comparisonPrice: { state: "known", amount: "2.5", currency: "USD", observedAt: "2026-01-01T00:00:00Z" },
    });
    await renderPreview({ items: [lot] });
    const facts = container.querySelector(".card-view-lot");
    expect(facts?.textContent).toContain("1 copy · Near mint");
    expect(facts?.textContent).not.toContain("Paid");
    expect(facts?.querySelectorAll("span")).toHaveLength(1);
  });

  it("shows No price in grey when the lot's comparison price is not known", async () => {
    const lot = item({
      ...firstLot,
      purchasePriceAmount: "3.50",
      comparisonPrice: { state: "unknown", reason: "unresolved", observedAt: "2026-01-01T00:00:00Z" },
    });
    await renderPreview({ items: [lot] });
    const price = container.querySelector(".card-view-printing strong");
    expect(price?.textContent).toBe("No price");
    expect(price?.className).toContain("card-view-no-price");
    expect(container.querySelector(".card-view-lot")?.textContent).toContain("Paid $3.50");
  });

  it("uses the lot's own finish and never offers a finish button or language list", async () => {
    const foilLot = item({ ...firstLot, finish: "foil", language: "ja" });
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, "http://127.0.0.1");
      if (parsed.pathname === "/api/cards/printing-picker") {
        return json(
          pickerBody(foilLot, [
            pickerOption(foilLot, { finish: "nonfoil" }),
            pickerOption(foilLot, { finish: "foil" }),
          ]),
        );
      }
      if (parsed.pathname === "/api/collection/printing-counts") return json({ counts: [] });
      return Response.json({ error: "Printing not found" }, { status: 404 });
    });
    await renderPreview({ items: [foilLot] });
    expect(container.querySelector(".card-view-number")?.textContent).toBe("#1 · Foil · Japanese");
    expect(container.querySelector(".foil-sheen-overlay")).not.toBeNull();
    expect(container.querySelector(".card-view-finishes")).toBeNull();
    expect(container.querySelector('select[aria-label="Language"]')).toBeNull();
  });

  it("steps through the items in order and wraps at both ends", async () => {
    const { onNavigate } = await renderPreview({ items: [firstLot, secondLot], initialIndex: 0 });
    expect(headingText()).toContain("A Good Day to Pie");
    await act(async () => buttonNamed("Previous card").click());
    expect(headingText()).toContain("A Killer Among Us");
    expect(onNavigate).toHaveBeenLastCalledWith(secondLot.lotId);
    await act(async () => buttonNamed("Next card").click());
    expect(headingText()).toContain("A Good Day to Pie");
    expect(onNavigate).toHaveBeenLastCalledWith(firstLot.lotId);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(headingText()).toContain("A Killer Among Us");
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(headingText()).toContain("A Good Day to Pie");
  });

  it("keeps Edit copy only for a scoped binder with a snapshot and callback, and disables it without a write token", async () => {
    await renderPreview();
    expect(button("Edit copy")).toBeTruthy();
    expect(button("Edit copy").disabled).toBe(false);

    await renderPreview({ writeToken: "" });
    expect(button("Edit copy").disabled).toBe(true);

    await act(async () => {
      root.render(
        <CollectionImagePreview
          items={[firstLot, secondLot]}
          initialIndex={0}
          onClose={() => {}}
          onNavigate={() => {}}
          writeToken="current-token"
        />,
      );
    });
    expect([...container.querySelectorAll("button")].some((candidate) => candidate.textContent === "Edit copy")).toBe(
      false,
    );
  });

  it("does not change the previewed card for arrow keys while Edit card is open", async () => {
    const { onNavigate } = await renderPreview();
    await act(async () => {
      button("Edit copy").click();
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
    expect(container.querySelector("dialog.collection-lot-correction")).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(headingText()).toContain("A Good Day to Pie");
    expect(onNavigate).not.toHaveBeenCalled();
    const findButton = (label: string) =>
      [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
    const targets = [findButton("Save"), findButton("Cancel"), field("Purchase price"), field("Quantity")];
    for (const target of targets) {
      for (const key of ["ArrowRight", "ArrowLeft"]) {
        await act(async () => {
          target!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        });
        expect(headingText()).toContain("A Good Day to Pie");
      }
    }
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("still moves to the next card with ArrowRight when the Edit dialog is closed", async () => {
    const { onNavigate } = await renderPreview();
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(headingText()).toContain("A Killer Among Us");
    expect(onNavigate).toHaveBeenCalledWith(secondLot.lotId);
  });

  it("opens a lot without a printing ID from the binder record alone", async () => {
    const lot = item({
      lotId: "22222222-2222-4222-8222-222222222223",
      oracleId: undefined,
      printingId: undefined,
      cardName: "The Great Henge",
      displayName: "The Banyan Tree",
      setName: "The Lost Caverns of Ixalan",
      setCode: "tle",
      collectorNumber: "41",
      finish: "foil",
      language: "ja",
      quantity: 2,
      condition: "good",
      purchasePriceAmount: "3.50",
      purchasePriceCurrency: "USD",
      comparisonPrice: { state: "known", amount: "4", currency: "USD", observedAt: "2026-01-01T00:00:00Z" },
    });
    await renderPreview({ items: [lot] });
    expect(container.querySelector("dialog.card-view")).not.toBeNull();
    expect(container.querySelector(".sheet.card-view h2")?.textContent).toContain("The Banyan Tree");
    expect(container.querySelector(".sheet.card-view h2 small")?.textContent).toBe("The Great Henge");
    expect(container.querySelector(".card-view-printing")?.textContent).toContain("The Lost Caverns of Ixalan");
    expect(container.querySelector(".card-view-number")?.textContent).toBe("#41 · Foil · Japanese");
    expect(container.querySelector(".card-view-printing strong")?.textContent).toBe("$4.00");
    expect(container.querySelector(".card-view-lot")?.textContent).toContain("2 copies · Good");
    expect(container.querySelector(".card-view-lot")?.textContent).toContain("Paid $3.50");
    expect(container.textContent).toContain("Card details are not available.");
    expect(container.querySelector('[aria-label="Rules text"]')).toBeNull();
    expect(button("Edit copy")).toBeTruthy();
    expect(button("Add to deck")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the lot's own printing when the card database lacks it, never showing another printing", async () => {
    const missingPrinting = "55555555-5555-4555-8555-555555555599";
    const lot = item({ ...firstLot, printingId: missingPrinting, setName: "Lot's own set", collectorNumber: "77" });
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, "http://127.0.0.1");
      if (parsed.pathname === "/api/cards/printing-picker") {
        return json(
          pickerBody(lot, [
            pickerOption(lot, {
              printingId: firstLot.printingId,
              setName: "Wrong Set",
              collectorNumber: "999",
            }),
          ]),
        );
      }
      if (parsed.pathname === "/api/collection/printing-counts") return json({ counts: [] });
      if (parsed.pathname === "/api/cards/printings") {
        return Response.json({ error: "Printing not found" }, { status: 404 });
      }
      return Response.json({ error: `Unexpected request ${url}` }, { status: 500 });
    });
    await renderPreview({ items: [lot] });
    expect(container.querySelector(".card-view-printing")?.textContent).toContain("Lot's own set");
    expect(container.querySelector(".card-view-number")?.textContent).toContain("#77");
    expect(container.textContent).toContain("Card details are not available.");
    expect(container.textContent).not.toContain("Wrong Set");
    expect(container.textContent).not.toContain("#999");
    expect(container.querySelector('[aria-label="Rules text"]')).toBeNull();
    expect(button("Add to deck")).toBeTruthy();
  });

  it("still fetches the exact printing when the picker list does not return it", async () => {
    const foreignPrinting = "55555555-5555-4555-8555-555555555577";
    const lot = item({
      ...firstLot,
      printingId: foreignPrinting,
      language: "ja",
    });
    const exact = printingBody({ ...lot, printingId: foreignPrinting }, { language: "ja" });
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, "http://127.0.0.1");
      if (parsed.pathname === "/api/cards/printing-picker") {
        return json(pickerBody(firstLot));
      }
      if (parsed.pathname === "/api/collection/printing-counts") return json({ counts: [] });
      if (parsed.pathname === "/api/cards/printings") return json(exact);
      return Response.json({ error: `Unexpected request ${url}` }, { status: 500 });
    });
    await renderPreview({ items: [lot] });
    expect(
      fetchMock.mock.calls.some(
        ([url]) =>
          url.includes("/api/cards/printings") &&
          url.includes(`printingId=${encodeURIComponent(foreignPrinting)}`) &&
          url.includes("scope=printing"),
      ),
    ).toBe(true);
    expect(container.querySelector(".card-view-art img")?.getAttribute("src")).toContain(foreignPrinting);
    expect(container.querySelector(".card-view-number")?.textContent).toContain("#1 · Regular · Japanese");
    expect(container.textContent).not.toContain("Card details are not available.");
  });
});

describe("a binder tile without its picture", () => {
  it("shows the missing-picture mark once the picture fails", async () => {
    await act(() =>
      root.render(
        <CollectionCard
          item={item({ imageUri: "/api/images/fixture/normal" })}
          view="grid"
          writeToken=""
          onPreview={() => {}}
        />,
      ),
    );
    await act(async () => void container.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(container.querySelector(".card-directory-image-unavailable")?.getAttribute("title")).toBe(
      "Picture not downloaded yet",
    );
  });
});
