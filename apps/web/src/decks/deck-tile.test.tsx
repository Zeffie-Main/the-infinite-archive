// @vitest-environment happy-dom
import { deckSummarySchema, type DeckSummary } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deckArtKey } from "./deck-artwork.js";
import { DeckTileBody } from "./deck-tile.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const printingId = "30000000-0000-4000-8000-000000000001";
const otherPrintingId = "30000000-0000-4000-8000-000000000002";

function summary(overrides: Record<string, unknown> = {}): DeckSummary {
  return deckSummarySchema.parse({
    deckId: "10000000-0000-4000-8000-000000000001",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId: "20000000-0000-4000-8000-000000000001",
    revision: 1,
    title: "Fixture Deck",
    entryCount: 1,
    commanderColors: ["W"],
    commanderColorState: "known",
    artwork: { printingId, faceIndex: -1 },
    registered: true,
    ...overrides,
  });
}

function artOptions(printing: string) {
  return {
    options: [
      {
        printingId: printing,
        faceIndex: -1,
        canonicalName: "Fixture Art",
        setCode: "tst",
        collectorNumber: "001",
        language: "en",
        smallImage: false,
      },
    ],
  };
}

describe("deck tile artwork lifecycle", () => {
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
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const render = (deck: DeckSummary) => act(async () => root.render(<DeckTileBody deck={deck} />));
  const status = () => container.querySelector(".deck-tile-art-status");
  const img = () => container.querySelector<HTMLImageElement>("img.deck-tile-art");

  it("shows the validation chip only for an eligible unvalidated version", async () => {
    const eligible = { format: "commander-paper-multiplayer", playableQuantity: 100, validation: null };
    await render(summary(eligible));
    expect(container.textContent).toContain("Needs validation");
    for (const state of ["in-progress", "valid", "invalid", "unknown"] as const) {
      await render(summary({ ...eligible, validation: { versionId: "20000000-0000-4000-8000-000000000001", state } }));
      expect(container.textContent).not.toContain("Needs validation");
    }
    await render(summary({ ...eligible, format: "no-format" }));
    expect(container.textContent).not.toContain("Needs validation");
    // Commander validation does not apply to a Modern deck of 100 cards.
    await render(summary({ ...eligible, format: "modern-paper" }));
    expect(container.textContent).toContain("Modern deck");
    expect(container.querySelector(".commander-colors")).toBeNull();
    expect(container.textContent).not.toContain("Needs validation");
    await render(summary({ ...eligible, commanderColorState: "none" }));
    expect(container.textContent).not.toContain("Needs validation");
    await render(summary({ ...eligible, playableQuantity: 99 }));
    expect(container.textContent).not.toContain("Needs validation");
  });

  it("keeps a failed-art status across a refreshed summary with the same art identity", async () => {
    await render(summary());
    expect(img()?.getAttribute("src")).toBe(`/api/images/${printingId}/-1/normal`);
    await act(async () => img()?.dispatchEvent(new Event("error")));
    expect(status()?.querySelector("[title]")?.getAttribute("title")).toBe("Picture not downloaded yet");

    // A new deck array object with the same printing/face does not remount the image.
    await render(summary());
    expect(img()?.getAttribute("src")).toBe(`/api/images/${printingId}/-1/normal`);
    expect(status()?.querySelector("[title]")?.getAttribute("title")).toBe("Picture not downloaded yet");

    // A different identity retries the image and clears the old status.
    await render(summary({ artwork: { printingId: otherPrintingId, faceIndex: -1 } }));
    expect(img()?.getAttribute("src")).toBe(`/api/images/${otherPrintingId}/-1/normal`);
    expect(status()).toBeNull();
  });

  it("ignores a late old-source error and clears a current failure when the image loads", async () => {
    await render(summary());
    const oldImage = img();
    await render(summary({ artwork: { printingId: otherPrintingId, faceIndex: -1 } }));
    expect(img()).not.toBe(oldImage);
    await act(async () => oldImage?.dispatchEvent(new Event("error")));
    expect(status()).toBeNull();
    await act(async () => img()?.dispatchEvent(new Event("error")));
    expect(status()).not.toBeNull();
    await act(async () => img()?.dispatchEvent(new Event("load")));
    expect(status()).toBeNull();
  });

  it("crops the server artwork by its artwork type line", async () => {
    await render(summary({ artworkTypeLine: "Legendary Planeswalker — Fixture" }));
    expect(img()?.classList.contains("card-crop--planeswalker")).toBe(true);
    await render(summary());
    expect(img()?.classList.contains("card-crop--planeswalker")).toBe(false);
  });

  it("keeps a plain tile when browser storage is blocked", async () => {
    const read = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });
    try {
      await render(summary({ artwork: null }));
      expect(img()).toBeNull();
      expect(container.textContent).toContain("Fixture Deck");
    } finally {
      read.mockRestore();
    }
  });

  it("rechecks legacy artwork when the active version changes", async () => {
    const deck = summary({ artwork: null });
    localStorage.setItem(deckArtKey(deck.deckId), JSON.stringify({ printingId, faceIndex: -1 }));
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => new Response(JSON.stringify(artOptions(printingId))))
      .mockImplementationOnce(async () => new Response(JSON.stringify(artOptions(otherPrintingId))));
    vi.stubGlobal("fetch", fetchMock);
    const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    await render(deck);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(img()?.getAttribute("src")).toBe(`/api/images/${printingId}/-1/normal`);

    await render({ ...deck });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await render(summary({ artwork: null, versionId: "20000000-0000-4000-8000-000000000002" }));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(img()).toBeNull();
  });

  it("drops a legacy lookup that settles after another deck replaces the tile", async () => {
    const deck = summary({ artwork: null });
    localStorage.setItem(deckArtKey(deck.deckId), JSON.stringify({ printingId, faceIndex: -1 }));
    let resolveLookup!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveLookup = resolve;
          }),
      ),
    );
    const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    await render(deck);
    await flush();
    await render(summary({ deckId: "10000000-0000-4000-8000-000000000002", artwork: null }));
    await act(async () => resolveLookup(new Response(JSON.stringify(artOptions(printingId)))));
    await flush();

    expect(img()).toBeNull();
    expect(container.textContent).toContain("Fixture Deck");
  });
});
