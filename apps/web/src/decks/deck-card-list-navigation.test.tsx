// @vitest-environment happy-dom
import { type DeckDocument, type DeckEntry, deckEntrySchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { DeckCardList } from "./deck-card-list.js";
import type { DeckEntryFacts } from "./deck-facts.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const id = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const entryId = (number: number) => `30000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const unknown = { state: "unknown", reason: "not-in-source" } as const;

const entry = (number: number, name: string, oracle: number, printing: number): DeckEntry =>
  deckEntrySchema.parse({
    entryId: entryId(number),
    board: "mainboard",
    quantity: 1,
    name,
    identity: { state: "known", oracleId: id(oracle) },
    printing: { state: "printing", printingId: id(printing), finish: { state: "exact", value: "nonfoil" } },
  });

const fact = (item: DeckEntry, manaValue: number, type: string): DeckEntryFacts =>
  ({
    entryId: item.entryId,
    manaValue: { state: "known", value: manaValue },
    type: { state: "known", value: type },
    colors: unknown,
    rarity: unknown,
    set: unknown,
    manaCost: unknown,
    art: {
      state: "known",
      printingId: item.printing.state === "printing" ? item.printing.printingId : id(1),
      faceIndex: 0,
      setCode: "tst",
      collectorNumber: "001",
      rarity: unknown,
      previewKind: "assigned",
      smallImage: true,
    },
  }) as unknown as DeckEntryFacts;

let container: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
  vi.unstubAllGlobals();
});

function workspace(
  entries: DeckEntry[],
  onOpenCard: ReturnType<typeof vi.fn>,
  overrides: Partial<DeckWorkspace> = {},
): DeckWorkspace {
  const document = {
    deckId: "fixture-deck",
    version: { versionId: "fixture-version", revision: 1, title: "Fixture Deck", entries, tokens: [] },
  } as unknown as DeckDocument;
  return {
    displayedDocument: document,
    buildMode: false,
    buildView: "list",
    deckCardView: "list",
    deckSort: "name",
    deckDirection: "asc",
    deckFilterField: "name",
    deckFilterValue: "",
    deckGroup: "none",
    organizationOpen: false,
    unavailableEntryArt: {},
    setUnavailableEntryArt: () => {},
    deckHoverPreview: null,
    deckPreviewVariants: new Map(),
    showDeckHoverPreview: () => {},
    onOpenCard,
    setDeckCardView: () => {},
    setDeckSort: () => {},
    setDeckDirection: () => {},
    setDeckFilterField: () => {},
    setDeckFilterValue: () => {},
    setDeckGroup: () => {},
    setOrganizationOpen: () => {},
    editsAllowed: false,
    catalogFacts: null,
    catalogFactsFailed: false,
    ...overrides,
  } as unknown as DeckWorkspace;
}

async function openRowInShownOrder(
  entries: DeckEntry[],
  factsByEntry: Map<string, DeckEntryFacts>,
  overrides: Partial<DeckWorkspace> = {},
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  const onOpenCard = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <DeckCardList
        workspace={workspace(entries, onOpenCard, overrides)}
        entries={entries}
        factsByEntry={factsByEntry}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const rows = [...container.querySelectorAll<HTMLElement>(".deck-entry-row[data-entry-id]")];
  const domOrder = rows.map((row) => row.dataset.entryId!);
  const clicked = rows[Math.min(1, rows.length - 1)]!;
  await act(async () => clicked.querySelector<HTMLButtonElement>(".deck-entry-thumbnail-button")?.click());
  const call = onOpenCard.mock.lastCall!;
  return {
    domOrder,
    shownOrder: (call[1] as { entryId: string }[]).map((item) => item.entryId),
    index: call[2] as number,
    clickedId: clicked.dataset.entryId!,
  };
}

test("cards open in the order shown when sorted by mana value descending", async () => {
  const alpha = entry(1, "Alpha", 1, 1);
  const bravo = entry(2, "Bravo", 2, 2);
  const charlie = entry(3, "Charlie", 3, 3);
  const facts = new Map([
    [alpha.entryId, fact(alpha, 1, "Creature")],
    [bravo.entryId, fact(bravo, 3, "Creature")],
    [charlie.entryId, fact(charlie, 2, "Creature")],
  ]);
  const result = await openRowInShownOrder([alpha, bravo, charlie], facts, {
    deckSort: "manaValue",
    deckDirection: "desc",
  });
  expect(result.domOrder).toEqual([bravo.entryId, charlie.entryId, alpha.entryId]);
  expect(result.shownOrder).toEqual(result.domOrder);
  expect(result.index).toBe(result.domOrder.indexOf(result.clickedId));
});

test("cards open in the order shown across a group border", async () => {
  const artifact = entry(1, "Artifact Card", 1, 1);
  const creature = entry(2, "Creature Card", 2, 2);
  const instant = entry(3, "Instant Card", 3, 3);
  const facts = new Map([
    [artifact.entryId, fact(artifact, 1, "Artifact")],
    [creature.entryId, fact(creature, 2, "Creature")],
    [instant.entryId, fact(instant, 3, "Instant")],
  ]);
  const result = await openRowInShownOrder([artifact, creature, instant], facts, {
    deckSort: "manaValue",
    deckDirection: "asc",
    deckGroup: "type",
  });
  expect(result.domOrder).toEqual([creature.entryId, instant.entryId, artifact.entryId]);
  expect(result.shownOrder).toEqual(result.domOrder);
  expect(result.index).toBe(result.domOrder.indexOf(result.clickedId));
});

test("cards hidden by the local search stay out of the shown order", async () => {
  const first = entry(1, "Fixture Alpha", 1, 1);
  const hidden = entry(2, "Other Bravo", 2, 2);
  const second = entry(3, "Fixture Charlie", 3, 3);
  const facts = new Map([
    [first.entryId, fact(first, 1, "Creature")],
    [hidden.entryId, fact(hidden, 5, "Creature")],
    [second.entryId, fact(second, 2, "Creature")],
  ]);
  const result = await openRowInShownOrder([first, hidden, second], facts, {
    deckSort: "manaValue",
    deckDirection: "desc",
    deckFilterValue: "fixture",
  });
  expect(result.domOrder).toEqual([second.entryId, first.entryId]);
  expect(result.shownOrder).toEqual(result.domOrder);
  expect(result.index).toBe(result.domOrder.indexOf(result.clickedId));
});
