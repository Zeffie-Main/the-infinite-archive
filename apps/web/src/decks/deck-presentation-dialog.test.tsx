// @vitest-environment happy-dom
import { type DeckSummary, deckSummarySchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckPresentationDialog } from "./deck-presentation-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => {
  class ApiError extends Error {
    readonly status: number;
    readonly code?: string;
    constructor(message: string, status: number, code?: string) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.code = code;
    }
  }
  return {
    readApiJson: vi.fn(),
    writeApiJson: vi.fn(),
    requestWriteToken: vi.fn(async () => "fresh-token"),
    parseWire: vi.fn((_schema: unknown, value: unknown) => value),
    buildApiQuery: vi.fn((params: Record<string, unknown>) => {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(params))
        if (value !== undefined && value !== null) search.set(key, String(value));
      const query = search.toString();
      return query ? `?${query}` : "";
    }),
    ApiError,
  };
});
vi.mock("../api/client.js", () => api);

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";
const entryId = "30000000-0000-4000-8000-000000000001";
const extraEntryId = "30000000-0000-4000-8000-000000000002";
const printingId = "40000000-0000-4000-8000-000000000001";
const tongueEn = "40000000-0000-4000-8000-000000000002";
const tongueJa = "40000000-0000-4000-8000-000000000003";

const deck: DeckSummary = deckSummarySchema.parse({
  deckId,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId,
  revision: 1,
  title: "Fixture Deck",
  entryCount: 2,
  commanderColors: ["W"],
  commanderColorState: "known",
  artwork: null,
  registered: false,
});

const deckDocument = {
  schemaVersion: 1,
  deckId,
  createdAt: "2026-11-01T00:00:00.000Z",
  version: {
    versionId,
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    title: "Fixture Deck",
    format: "commander-paper-multiplayer",
    notes: "",
    preferences: {},
    entries: [
      {
        entryId,
        board: "commander",
        quantity: 1,
        name: "Fixture Lore",
        identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000001" },
        printing: { state: "printing", printingId, finish: { state: "exact", value: "nonfoil" } },
      },
      {
        entryId: extraEntryId,
        board: "mainboard",
        quantity: 1,
        name: "Fixture Extra",
        identity: { state: "unknown", unresolvedId: entryId, reason: "unresolved" },
        printing: { state: "unlocked" },
      },
    ],
  },
};

const artOptions = {
  options: [
    {
      printingId,
      faceIndex: -1,
      canonicalName: "Fixture Lore",
      setCode: "lore",
      collectorNumber: "L01",
      language: "en",
      smallImage: false,
    },
    {
      printingId: tongueEn,
      faceIndex: -1,
      canonicalName: "Fixture Tongue",
      setCode: "tng",
      collectorNumber: "T01",
      language: "en",
      smallImage: true,
    },
    {
      printingId: tongueJa,
      faceIndex: -1,
      canonicalName: "Fixture Tongue",
      setCode: "tng",
      collectorNumber: "T02",
      language: "ja",
      smallImage: true,
    },
  ],
};

describe("deck presentation editor", () => {
  let container: HTMLDivElement;
  let root: Root;
  let onClose: () => void;
  let onSaved: () => void;
  let onStale: () => Promise<void>;

  beforeEach(() => {
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
    api.requestWriteToken.mockReset();
    api.requestWriteToken.mockResolvedValue("fresh-token");
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path === `/api/decks/${deckId}`) return { document: deckDocument };
      if (path === `/api/decks/${deckId}/versions/${versionId}/art-options`) return artOptions;
      throw new Error(`Unexpected read: ${path}`);
    });
    api.writeApiJson.mockResolvedValue({});
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    onClose = vi.fn(() => {});
    onSaved = vi.fn(() => {});
    onStale = vi.fn(async () => {});
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
  });

  const render = async (writeToken = "t") => {
    await act(async () =>
      root.render(
        <DeckPresentationDialog
          deck={deck}
          writeToken={writeToken}
          onClose={onClose}
          onSaved={onSaved}
          onStale={onStale}
        />,
      ),
    );
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  const input = () => container.querySelector<HTMLInputElement>(".deck-image-name input");
  const setInput = (value: string) => {
    const element = input();
    if (!element) throw new Error("Name input missing");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const save = () => container.querySelector<HTMLButtonElement>(".deck-image-actions .sheet-primary");
  const formatSelect = () => container.querySelector<HTMLSelectElement>(".deck-image-format select");
  const setFormat = (value: string) => {
    const element = formatSelect();
    if (!element) throw new Error("Format select missing");
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const confirm = () => container.querySelector<HTMLElement>(".deck-format-confirm");
  const cards = () => [...container.querySelectorAll<HTMLButtonElement>(".deck-image-card")];
  const versions = () => container.querySelector<HTMLInputElement>(".deck-image-versions input");
  const cardNamed = (name: string) => cards().find((card) => card.textContent?.includes(name));

  it("loads the deck's art in one batched request, not one per printing", async () => {
    await render();
    expect(api.readApiJson).toHaveBeenCalledTimes(3);
    expect(api.readApiJson).toHaveBeenCalledWith(`/api/decks/${deckId}/versions/${versionId}/art-options`);
    expect(api.readApiJson).toHaveBeenCalledWith(`/api/decks/${deckId}/versions/${versionId}/facts`);
    expect(api.readApiJson.mock.calls.some(([path]) => String(path).startsWith("/api/cards/printings"))).toBe(false);
    expect(cards()).toHaveLength(2);
  });

  it("shows only the deck's own exact printing art", async () => {
    await render();
    const names = cards().map((card) => card.querySelector(".deck-image-card-name")?.textContent);
    expect(names).toEqual(["Fixture Lore", "Fixture Tongue"]);
    expect(container.textContent).not.toContain("Fixture Extra");
    const lore = cardNamed("Fixture Lore");
    expect(lore?.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the other in-deck printings when Versions is on", async () => {
    await render();
    expect(cards()).toHaveLength(2);
    await act(async () => versions()?.click());
    expect(cards()).toHaveLength(3);
    expect(container.textContent).toContain("TNG T01");
    expect(container.textContent).toContain("TNG T02");
  });

  it("requests small only for a face that has a small scan", async () => {
    await render();
    // The normal-only face must not request a size the image route cannot serve.
    expect(cardNamed("Fixture Lore")?.querySelector("img")?.getAttribute("src")).toBe(
      `/api/images/${printingId}/-1/normal`,
    );
    expect(cardNamed("Fixture Tongue")?.querySelector("img")?.getAttribute("src")).toBe(
      `/api/images/${tongueEn}/-1/small`,
    );
  });

  it("saves the exact printing and face chosen in the grid", async () => {
    await render();
    await act(async () => versions()?.click());
    const ja = cards().find((card) => card.textContent?.includes("T02"));
    expect(ja).toBeTruthy();
    await act(async () => ja?.click());
    expect(ja?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => save()?.click());
    expect(api.writeApiJson).toHaveBeenCalledWith(
      `/api/decks/${deckId}/presentation`,
      expect.objectContaining({
        body: expect.objectContaining({ artwork: { printingId: tongueJa, faceIndex: -1 } }),
      }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("removes the image by saving a null artwork reference", async () => {
    const deckWithArt = deckSummarySchema.parse({ ...deck, artwork: { printingId, faceIndex: -1 } });
    await act(async () =>
      root.render(
        <DeckPresentationDialog
          deck={deckWithArt}
          writeToken="t"
          onClose={onClose}
          onSaved={onSaved}
          onStale={onStale}
        />,
      ),
    );
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove image"]')?.click());
    expect(container.textContent).toContain("No image");
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(cards()[0]);
    expect(document.activeElement).not.toBe(document.body);
    await act(async () => save()?.click());
    expect(api.writeApiJson).toHaveBeenCalledWith(
      `/api/decks/${deckId}/presentation`,
      expect.objectContaining({ body: expect.objectContaining({ artwork: null }) }),
    );
  });

  it("asks before changing format; Cancel and Escape write nothing and keep the edit", async () => {
    await render();
    expect(formatSelect()?.value).toBe("commander-paper-multiplayer");
    await act(async () => setFormat("no-format"));
    expect(container.querySelector(".deck-image-preview-copy")?.textContent).toContain("No format");
    await act(async () => save()?.click());
    expect(confirm()?.textContent).toContain("Change format from Commander to No format?");
    expect(confirm()?.textContent).toContain("This saves a new deck revision and rechecks the deck.");
    expect(api.writeApiJson).not.toHaveBeenCalled();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(confirm()?.querySelector(".sheet-primary"));
    await act(async () => confirm()?.querySelector<HTMLButtonElement>(".secondary-button")?.click());
    expect(confirm()).toBeNull();
    expect(container.querySelector("dialog")).not.toBeNull();
    expect(formatSelect()?.value).toBe("no-format");
    expect(api.writeApiJson).not.toHaveBeenCalled();

    await act(async () => save()?.click());
    expect(confirm()).not.toBeNull();
    await act(async () =>
      confirm()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(confirm()).toBeNull();
    expect(container.querySelector("dialog")).not.toBeNull();
    expect(api.writeApiJson).not.toHaveBeenCalled();
  });

  it("writes one new revision with the new format, then saves the presentation", async () => {
    const nextVersionId = "20000000-0000-4000-8000-000000000002";
    api.writeApiJson.mockImplementation(async (path: string) =>
      path === `/api/decks/${deckId}/versions`
        ? {
            document: {
              ...deckDocument,
              version: {
                ...deckDocument.version,
                versionId: nextVersionId,
                revision: 2,
                previousVersionId: versionId,
                format: "no-format",
              },
            },
          }
        : {
            document: {
              ...deckDocument,
              version: {
                ...deckDocument.version,
                versionId: nextVersionId,
                revision: 2,
                previousVersionId: versionId,
                format: "no-format",
              },
            },
            artwork: null,
          },
    );
    await render();
    await act(async () => setFormat("no-format"));
    await act(async () => save()?.click());
    await act(async () => confirm()?.querySelector<HTMLButtonElement>(".sheet-primary")?.click());
    expect(api.writeApiJson).toHaveBeenCalledTimes(2);
    expect(api.writeApiJson).toHaveBeenNthCalledWith(
      1,
      `/api/decks/${deckId}/versions`,
      expect.objectContaining({
        body: expect.objectContaining({
          expectedActiveVersionId: versionId,
          document: expect.objectContaining({
            version: expect.objectContaining({ format: "no-format" }),
          }),
        }),
      }),
    );
    expect(api.writeApiJson).toHaveBeenNthCalledWith(
      2,
      `/api/decks/${deckId}/presentation`,
      expect.objectContaining({
        body: expect.objectContaining({ expectedActiveVersionId: nextVersionId }),
      }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("keeps the current format as a presentation-only save", async () => {
    await render();
    await act(async () => setInput("Renamed deck"));
    await act(async () => save()?.click());
    expect(api.writeApiJson).toHaveBeenCalledTimes(1);
    expect(api.writeApiJson).toHaveBeenCalledWith(
      `/api/decks/${deckId}/presentation`,
      expect.objectContaining({ body: expect.objectContaining({ expectedActiveVersionId: versionId }) }),
    );
    expect(api.writeApiJson.mock.calls.some(([path]) => String(path).endsWith("/versions"))).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("keeps a store upgrade refusal readable and does not mark the editor stale", async () => {
    api.writeApiJson.mockRejectedValueOnce(new api.ApiError("store too old", 409, "deck-format-upgrade-required"));
    await render();
    await act(async () => setFormat("no-format"));
    await act(async () => save()?.click());
    await act(async () => confirm()?.querySelector<HTMLButtonElement>(".sheet-primary")?.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This store needs an upgrade before changing a deck's format.",
    );
    expect(container.querySelector("dialog")).not.toBeNull();
    expect(onStale).not.toHaveBeenCalled();
  });

  it("cancels without writing", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>(".deck-image-actions .secondary-button")?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.writeApiJson).not.toHaveBeenCalled();
  });

  it("shows a load error inline and retries the whole read", async () => {
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path === `/api/decks/${deckId}`) return { document: deckDocument };
      throw new Error("Fixture art read failed");
    });
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Fixture art read failed");
    expect(save()?.disabled).toBe(true);
    expect(cards()).toHaveLength(0);
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path === `/api/decks/${deckId}`) return { document: deckDocument };
      if (path === `/api/decks/${deckId}/versions/${versionId}/art-options`) return artOptions;
      throw new Error(`Unexpected read: ${path}`);
    });
    await act(async () => container.querySelector<HTMLButtonElement>(".deck-image-load-error button")?.click());
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(cards()).toHaveLength(2);
    expect(save()?.disabled).toBe(false);
  });

  it("can rename and save when legacy browser storage is blocked", async () => {
    const read = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });
    try {
      await render();
      await act(async () => setInput("Renamed deck"));
      expect(save()?.disabled).toBe(false);
      await act(async () => save()?.click());
      expect(api.writeApiJson).toHaveBeenCalledWith(
        `/api/decks/${deckId}/presentation`,
        expect.objectContaining({
          body: expect.objectContaining({ title: "Renamed deck", artwork: { printingId, faceIndex: -1 } }),
        }),
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  it("marks only real name validation and describes it from the name field", async () => {
    await render();
    await act(async () => setInput("x".repeat(501)));
    await act(async () => save()?.click());
    expect(api.writeApiJson).not.toHaveBeenCalled();
    expect(input()?.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input()?.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(container.querySelector(`[id="${describedBy}"]`)?.textContent).toBe(
      "Deck names must be 500 characters or fewer.",
    );
  });

  it("shows an operation failure beside the name without marking the name invalid", async () => {
    api.writeApiJson.mockRejectedValueOnce(new Error("Fixture save failure"));
    await render();
    await act(async () => setInput("Renamed deck"));
    await act(async () => save()?.click());
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Fixture save failure");
    expect(input()?.getAttribute("aria-invalid")).toBeNull();
    expect(input()?.getAttribute("aria-describedby")).toBeNull();
  });

  it("treats a 409 as an operation failure, not a name error", async () => {
    api.writeApiJson.mockRejectedValueOnce(new api.ApiError("stale", 409));
    await render();
    await act(async () => setInput("Renamed deck"));
    await act(async () => save()?.click());
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The deck or catalog changed since this editor was opened. Close it and reopen it before saving.",
    );
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(input()?.getAttribute("aria-invalid")).toBeNull();
    expect(input()?.getAttribute("aria-describedby")).toBeNull();
  });

  it("prevents a name-only save after an initial read fails", async () => {
    api.readApiJson.mockRejectedValue(new Error("Fixture read failed"));
    await render();
    await act(async () => setInput("Renamed deck"));
    expect(save()?.disabled).toBe(true);
    await act(async () => save()?.click());
    expect(api.writeApiJson).not.toHaveBeenCalled();
  });

  it("fetches a write token before saving a presentation when the session has none", async () => {
    await render("");
    await act(async () => setInput("Renamed deck"));
    await act(async () => save()?.click());
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(api.requestWriteToken).toHaveBeenCalledTimes(1);
    expect(api.writeApiJson).toHaveBeenCalledTimes(1);
    expect(api.writeApiJson).toHaveBeenCalledWith(
      `/api/decks/${deckId}/presentation`,
      expect.objectContaining({ writeToken: "fresh-token" }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("saves once when Save is double-clicked while the token is fetched", async () => {
    let release!: (token: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    api.requestWriteToken.mockReturnValueOnce(pending);
    await render("");
    await act(async () => setInput("Renamed deck"));
    await act(async () => {
      save()?.click();
      save()?.click();
    });
    await act(async () => release("fresh-token"));
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(api.requestWriteToken).toHaveBeenCalledTimes(1);
    expect(api.writeApiJson).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("crops the deck picture preview from the saved artwork type line", async () => {
    const deckWithWalkers = deckSummarySchema.parse({
      ...deck,
      artwork: { printingId, faceIndex: -1 },
      artworkTypeLine: "Legendary Planeswalker — Fixture",
    });
    await act(async () =>
      root.render(
        <DeckPresentationDialog
          deck={deckWithWalkers}
          writeToken="t"
          onClose={onClose}
          onSaved={onSaved}
          onStale={onStale}
        />,
      ),
    );
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    const art = container.querySelector(".binder-image-preview-art");
    expect(art?.classList.contains("card-crop--planeswalker")).toBe(true);
  });

  it("crops a chosen deck picture from that deck entry's type line", async () => {
    api.readApiJson.mockImplementation(async (path: string) => {
      if (path === `/api/decks/${deckId}`) return { document: deckDocument };
      if (path === `/api/decks/${deckId}/versions/${versionId}/art-options`) return artOptions;
      if (path === `/api/decks/${deckId}/versions/${versionId}/facts`)
        return {
          versionId,
          facts: [{ entryId, type: { state: "known", value: "Enchantment — Saga" } }],
        };
      throw new Error(`Unexpected read: ${path}`);
    });
    await render();
    const art = container.querySelector(".binder-image-preview-art");
    expect(art?.classList.contains("card-crop--saga")).toBe(true);
  });
});
