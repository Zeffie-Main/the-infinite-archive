// @vitest-environment happy-dom
import {
  type DeckDocument,
  type DeckEntry,
  type DeckToken,
  deckEntryIdSchema,
  deckVersionIdSchema,
  printingIdSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DeckEntryFacts, type DeckFactsIndex, indexDeckFacts } from "./deck-facts.js";
import { document as deck } from "./edit-buffer.fixture.js";
import { DeckEditBuffer, type DeckSaveSnapshot } from "./edit-buffer.js";
import { SaveFailureBar } from "./save-failure-bar.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const retrySave = vi.fn(async (_rebind?: boolean) => true);
const discardUnsavedEdits = vi.fn();
const entries = (quantity: number): DeckEntry[] => deck.version.entries.map((entry) => ({ ...entry, quantity }));
const token = (suffix: string, name: string, extra: Partial<DeckToken> = {}): DeckToken => ({
  relatedScryfallId: printingIdSchema.parse(`50000000-0000-4000-8000-00000000000${suffix}`),
  name,
  ...extra,
});
const treasure = token("1", "Treasure");
const unknown = { state: "unknown", reason: "not-in-source" } as const;
const entryFact = (entryId: string, printingId: string, setCode: string, collectorNumber: string): DeckEntryFacts => ({
  entryId,
  manaValue: unknown,
  type: unknown,
  colors: unknown,
  rarity: unknown,
  set: unknown,
  manaCost: unknown,
  art: {
    state: "known",
    printingId: printingIdSchema.parse(printingId),
    faceIndex: 0,
    setCode,
    collectorNumber,
    rarity: unknown,
    previewKind: "assigned",
    smallImage: false,
  },
});
const headAfter = (desired: DeckEntry[], id = "20000000-0000-4000-8000-0000000000aa"): DeckSaveSnapshot => ({
  document: {
    ...deck,
    version: {
      ...deck.version,
      entries: desired,
      revision: 2,
      previousVersionId: deck.version.versionId,
      versionId: deckVersionIdSchema.parse(id),
    },
  },
});

/** A real buffer driven into its failed state; the bar reads it the way the screen does. */
async function failedBuffer(
  readHead: () => Promise<DeckSaveSnapshot>,
  draft = entries(16),
  tokens: DeckToken[] = [treasure],
  base: DeckDocument = deck,
) {
  const buffer = new DeckEditBuffer(
    { document: base },
    vi.fn().mockRejectedValue(new Error("Fixture save failure")),
    vi.fn(),
    vi.fn(),
    { readHead, adopted: vi.fn() },
  );
  buffer.manual = true;
  buffer.edit(draft, tokens);
  await buffer.commit();
  return buffer;
}
async function render(
  buffer: DeckEditBuffer,
  saveFailure = "Deck changes could not be saved: Fixture save failure",
  deckFactsIndex?: DeckFactsIndex,
) {
  const recheckSave = async () => {
    await buffer.recheck();
    await act(async () => root.render(<SaveFailureBar workspace={workspace()} />));
  };
  const workspace = () =>
    ({
      deckId: deck.deckId,
      buffers: { current: new Map([[deck.deckId, buffer]]) },
      saveFailure,
      retrySave,
      recheckSave,
      discardUnsavedEdits,
      deckFactsIndex: { current: deckFactsIndex },
    }) as unknown as DeckWorkspace;
  await act(async () => root.render(<SaveFailureBar workspace={workspace()} />));
}
const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === name);
const click = (name: string) => act(async () => button(name)?.click());

beforeEach(() => {
  retrySave.mockClear();
  discardUnsavedEdits.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("SaveFailureBar", () => {
  it("keeps Retry and Discard for a transient failure", async () => {
    await render(await failedBuffer(async () => ({ document: deck })));
    expect(container.textContent).toContain("Fixture save failure");
    expect(container.textContent).toContain("Your edits are still here.");
    await click("Retry");
    expect(retrySave).toHaveBeenCalledWith();
    await click("Discard");
    expect(discardUnsavedEdits).toHaveBeenCalledOnce();
  });

  it("offers a conflict only review and discard, with the draft delta tied to the saved revision", async () => {
    await render(await failedBuffer(async () => headAfter(entries(6))));
    expect(container.textContent).toContain("revision 2");
    expect(button("Retry")).toBeUndefined();
    expect(container.querySelector('[role="region"]')).toBeNull();
    await click("Review changes");
    const review = container.querySelector('[role="region"]');
    expect(review?.textContent).toContain("Your changes since revision 1; the latest saved revision is 2");
    expect(review?.textContent).toContain("Fixture land +15");
    expect(review?.textContent).toContain("Token printings changed");
    expect(retrySave).not.toHaveBeenCalled();
    expect(button("Discard")).toBeDefined();
  });

  const movedToSideboard = (): DeckEntry => ({
    ...deck.version.entries[0]!,
    board: "sideboard",
    printing: {
      state: "printing",
      printingId: printingIdSchema.parse("50000000-0000-4000-8000-000000000001"),
      finish: { state: "exact", value: "foil" },
    },
  });

  it("disambiguates repeated names by board, finish and assigned printing facts on a board move", async () => {
    const moved = movedToSideboard();
    const facts = indexDeckFacts(
      deck.deckId,
      [moved],
      [entryFact(moved.entryId, "50000000-0000-4000-8000-000000000001", "M21", "123")],
    );
    await render(await failedBuffer(async () => headAfter(entries(6)), [moved], []), undefined, facts);
    await click("Review changes");
    expect([...container.querySelectorAll('[role="region"] li')].map((item) => item.textContent)).toEqual([
      "Fixture land −1 · Mainboard · Printing not specified",
      "Fixture land +1 · Sideboard · M21 · #123 · Foil",
    ]);
  });

  it("uses the shared exact-printing details fallback when printing facts are missing", async () => {
    await render(await failedBuffer(async () => headAfter(entries(6)), [movedToSideboard()], []));
    await click("Review changes");
    expect([...container.querySelectorAll('[role="region"] li')].map((item) => item.textContent)).toEqual([
      "Fixture land −1 · Mainboard · Printing not specified",
      "Fixture land +1 · Sideboard · Exact printing details unavailable · Foil",
    ]);
  });

  it("distinguishes same-name same-board same-finish printings by set and collector label", async () => {
    const baseEntry: DeckEntry = {
      ...deck.version.entries[0]!,
      printing: {
        state: "printing",
        printingId: printingIdSchema.parse("50000000-0000-4000-8000-000000000001"),
        finish: { state: "exact", value: "nonfoil" },
      },
    };
    const draftEntry: DeckEntry = {
      ...baseEntry,
      entryId: deckEntryIdSchema.parse("30000000-0000-4000-8000-000000000002"),
      printing: {
        state: "printing",
        printingId: printingIdSchema.parse("50000000-0000-4000-8000-000000000002"),
        finish: { state: "exact", value: "nonfoil" },
      },
    };
    const base: DeckDocument = { ...deck, version: { ...deck.version, entries: [baseEntry] } };
    const facts = indexDeckFacts(
      deck.deckId,
      [baseEntry, draftEntry],
      [
        entryFact(baseEntry.entryId, "50000000-0000-4000-8000-000000000001", "LEA", "232"),
        entryFact(draftEntry.entryId, "50000000-0000-4000-8000-000000000002", "M21", "123"),
      ],
    );
    await render(await failedBuffer(async () => headAfter(entries(6)), [draftEntry], [], base), undefined, facts);
    await click("Review changes");
    expect([...container.querySelectorAll('[role="region"] li')].map((item) => item.textContent)).toEqual([
      "Fixture land −1 · Mainboard · LEA · #232 · Regular",
      "Fixture land +1 · Mainboard · M21 · #123 · Regular",
    ]);
  });

  it("reviews a token-only difference with the tokens that were added, removed or changed", async () => {
    await render(await failedBuffer(async () => headAfter(entries(6)), entries(1)));
    await click("Review changes");
    const review = container.querySelector('[role="region"]');
    expect(review?.textContent).toContain("Token printings changed");
    expect(review?.querySelector("li")?.textContent).toBe("Token printings changed");
    expect([...review!.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "Token printings changed",
      "Added: Treasure",
    ]);
    expect(review?.textContent).not.toContain("50000000");
  });

  it("names a changed token printing and a removed token without raw database IDs", async () => {
    const before = token("1", "Treasure", { typeLine: "Token Artifact — Treasure" });
    const after = token("2", "Treasure", {
      typeLine: "Token Artifact — Treasure",
      replaces: before.relatedScryfallId,
    });
    const base: DeckDocument = {
      ...deck,
      version: { ...deck.version, tokens: [before, token("3", "Clue")] },
    };
    await render(await failedBuffer(async () => headAfter(entries(6)), entries(1), [after], base));
    await click("Review changes");
    const review = container.querySelector('[role="region"]');
    expect([...review!.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "Token printings changed",
      "Changed printing: Treasure",
      "Removed: Clue",
    ]);
    expect(review?.textContent).not.toContain("50000000");
  });

  it("does not guess a token replacement from matching name and type", async () => {
    const before = token("1", "Treasure", { typeLine: "Token Artifact — Treasure" });
    const after = token("2", "Treasure", { typeLine: "Token Artifact — Treasure" });
    const base: DeckDocument = {
      ...deck,
      version: { ...deck.version, tokens: [before] },
    };
    await render(await failedBuffer(async () => headAfter(entries(6)), entries(1), [after], base));
    await click("Review changes");
    expect([...container.querySelectorAll('[role="region"] li')].map((item) => item.textContent)).toEqual([
      "Token printings changed",
      "Removed: Treasure",
      "Added: Treasure",
    ]);
  });

  it("rechecks only when opening the review, not when closing it", async () => {
    const readHead = vi.fn(async () => headAfter(entries(6)));
    await render(await failedBuffer(readHead));
    expect(readHead).toHaveBeenCalledOnce();
    await click("Review changes");
    expect(readHead).toHaveBeenCalledTimes(2);
    await click("Review changes");
    expect(readHead).toHaveBeenCalledTimes(2);
  });

  it("rebinds a changed catalog only through its own button", async () => {
    await render(
      await failedBuffer(async () => ({
        document: deck,
        catalogReview: { referenceEpoch: "2" } as never,
      })),
    );
    expect(button("Retry")).toBeUndefined();
    expect(container.textContent).toContain(
      "The card data changed since you started editing. Your edits are still here and can be saved on the current data.",
    );
    await click("Retry on current catalog");
    expect(retrySave).toHaveBeenCalledWith(true);
  });

  it("keeps the draft and offers Check again when the check failed", async () => {
    await render(
      await failedBuffer(async () => {
        throw new Error("Offline");
      }),
    );
    expect(container.textContent).toContain("could not be checked");
    expect(button("Retry")).toBeUndefined();
    await click("Check again");
    expect(discardUnsavedEdits).not.toHaveBeenCalled();
  });

  it("says an earlier save went through when only later edits remain", async () => {
    const buffer = new DeckEditBuffer(
      { document: deck },
      vi.fn().mockRejectedValue(new Error("Save response unavailable")),
      vi.fn(),
      vi.fn(),
      { readHead: async () => headAfter(entries(2)), adopted: vi.fn() },
    );
    buffer.manual = true;
    buffer.edit(entries(2));
    const committing = buffer.commit();
    buffer.edit(entries(4));
    await committing;
    await render(buffer, "Deck changes could not be saved: Save response unavailable");
    expect(container.textContent).toContain("Your earlier save went through.");
    expect(container.textContent).toContain("Save response unavailable.");
    expect(container.textContent).toContain("Choose Retry to save them.");
    expect(container.textContent).toContain("Changes made since are still here.");
    expect(container.textContent).not.toContain("Deck changes could not be saved");
    await click("Retry");
    expect(retrySave).toHaveBeenCalledWith();
  });
});
