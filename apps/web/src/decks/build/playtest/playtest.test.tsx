// @vitest-environment happy-dom
import {
  type DeckEntry,
  type DeckTokenCard,
  type DeckTokensResponse,
  deckEntryIdSchema,
  oracleIdSchema,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeckEntryFacts } from "../../deck-facts.js";
import { Playtest } from "./playtest.js";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function entries(quantity: number, withSideboard = false) {
  const entry: DeckEntry = {
    entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
    name: "Island",
    board: "mainboard",
    quantity,
    identity: {
      state: "unknown",
      unresolvedId: unresolvedDeckIdentityIdSchema.parse("10000000-0000-4000-8000-000000000002"),
      reason: "unresolved",
    },
    printing: { state: "unlocked" },
  };
  const list = quantity ? [entry] : [];
  if (withSideboard) {
    list.push({
      ...entry,
      entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000003"),
      board: "sideboard",
      quantity: 1,
    });
  }
  return list;
}

async function render(quantity: number, withSideboard = false) {
  await act(async () =>
    root.render(
      <Playtest
        visible
        entries={entries(quantity, withSideboard)}
        deckName="Test deck"
        onExit={() => {}}
        imageSource={() => undefined}
      />,
    ),
  );
}

function button(name: string) {
  const match = [...container.querySelectorAll("button")].find(
    (item) => item.firstChild?.textContent?.trim() === name || item.getAttribute("aria-label") === name,
  );
  if (!match) throw new Error(`Missing button: ${name}`);
  return match;
}

async function click(name: string) {
  await act(async () => button(name).click());
}

function cards(zone?: string) {
  return [
    ...(zone ? container.querySelector(`[aria-label="${zone}"]`)! : container).querySelectorAll<HTMLButtonElement>(
      "[data-playtest-card]",
    ),
  ];
}

async function press(card: HTMLElement, key: string) {
  await act(async () => card.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

async function pressWith(card: HTMLElement, init: KeyboardEventInit) {
  await act(async () => card.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
}

async function rightClick(element: Element) {
  await act(async () =>
    element.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }),
    ),
  );
}

async function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("missing input value setter");
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const libraryMenuLabels = () =>
  [...container.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.firstChild?.textContent);

const libraryViewCards = () => [
  ...container.querySelectorAll<HTMLButtonElement>(".sheet [data-playtest-library-card]"),
];
const libraryViewIds = () => libraryViewCards().map((card) => card.dataset.playtestLibraryCard!);

function namedDeck(specs: [string, number][]): DeckEntry[] {
  return specs.map(([name, quantity], index) => ({
    ...entries(1)[0]!,
    entryId: deckEntryIdSchema.parse(`10000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`),
    name,
    quantity,
  }));
}

const knownFact = (value: string | number) => ({ state: "known" as const, value });
const unknownFact = { state: "unknown" as const, reason: "not-provided" as const };

function deckFact(entryId: string, type: string | null, manaValue: number | null): DeckEntryFacts {
  return {
    entryId,
    type: type === null ? unknownFact : knownFact(type),
    manaValue: manaValue === null ? unknownFact : knownFact(manaValue),
  } as DeckEntryFacts;
}

type TypedCard = [name: string, quantity: number, type: string | null, manaValue: number | null];

function typedDeck(specs: TypedCard[]) {
  const list = namedDeck(specs.map(([name, quantity]): [string, number] => [name, quantity]));
  const factsByEntry = new Map<string, DeckEntryFacts>();
  for (const [index, entry] of list.entries()) {
    const [, , type, manaValue] = specs[index]!;
    factsByEntry.set(entry.entryId, deckFact(entry.entryId, type, manaValue));
  }
  return { list, factsByEntry };
}

function libraryField<T extends HTMLInputElement | HTMLSelectElement>(label: string): T {
  const sheet = container.querySelector(".sheet")!;
  const match = [...sheet.querySelectorAll<HTMLElement>("label")].find(
    (item) => item.firstElementChild?.textContent === label,
  );
  if (!match) throw new Error(`Missing library field: ${label}`);
  return match.querySelector<T>("input, select")!;
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function openLibrarySearch() {
  await rightClick(cards("Library")[0]!);
  await click("Search library");
}

async function readLibraryOrder() {
  await rightClick(cards("Library")[0]!);
  await click("Search library");
  const ids = libraryViewIds();
  await click("Close");
  return ids;
}

it.each([0, 6])("deals nothing and says so under seven mainboard cards (%i)", async (quantity) => {
  await render(quantity);
  expect(container.textContent).toContain("Add at least 7 mainboard cards");
  expect(container.querySelector(".playtest-fan")).toBeNull();
});

it("deals the opening seven as soon as it opens, with no Start button and no deck list", async () => {
  await render(10);
  expect(container.querySelectorAll('[aria-label="Opening hand"] [data-playtest-card]')).toHaveLength(7);
  expect([...container.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Start")).toBe(false);
  expect(container.querySelector("details")).toBeNull();
});

it("keeps a card that is in both the old and the new hand mounted across a mulligan", async () => {
  await render(10);
  const before = new Map(cards().map((card) => [card.dataset.playtestCard, card]));
  await click("Mulligan");
  const after = cards();
  expect(after).toHaveLength(7);
  // Seven of ten cards are in each hand, so at least four ids repeat; those exact elements must survive.
  const kept = after.filter((card) => before.has(card.dataset.playtestCard));
  expect(kept.length).toBeGreaterThanOrEqual(4);
  for (const card of kept) expect(card).toBe(before.get(card.dataset.playtestCard));
});

it("requires exactly one bottom card after the second mulligan and makes board peek read-only", async () => {
  await render(10);
  const heading = container.querySelector<HTMLElement>(".playtest-mulligan h2")!;
  expect(container.querySelectorAll(".playtest-fan .playtest-card-slot")).toHaveLength(7);
  await press(heading, "m");
  expect(button("Keep Hand").disabled).toBe(false);
  await press(heading, "m");
  await press(heading, "Enter");
  expect(button("Keep Hand").disabled).toBe(true);
  expect(container.textContent).toContain("Select 0 / 1 cards");
  await click("View Battlefield");
  expect(container.querySelector<HTMLButtonElement>(".playtest-turn-button")?.disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Draw a card"]')?.disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Increase life"]')?.disabled).toBe(true);
  expect(cards("Hand")[0]?.getAttribute("aria-disabled")).toBe("true");
  await press(cards("Hand")[0]!, "Enter");
  expect(cards("Battlefield")).toHaveLength(0);
  await click("Return to mulligan");
  await act(async () => cards()[0]!.click());
  await act(async () => cards()[1]!.click());
  expect(container.textContent).toContain("Select 1 / 1 cards");
  expect(cards()[1]?.getAttribute("aria-pressed")).toBe("false");
  expect(button("Keep Hand").disabled).toBe(false);
  await act(async () => cards()[0]!.click());
  expect(button("Keep Hand").disabled).toBe(true);
});

it("untaps the battlefield and draws on Next turn, and keeps the game when the draft changes", async () => {
  await render(10);
  await click("Keep Hand");
  expect(container.textContent).toContain("Command zone");
  await press(cards("Hand")[0]!, "Enter");
  await press(cards("Battlefield")[0]!, "t");
  expect(cards("Battlefield")[0]?.getAttribute("aria-label")).toBe("Island, tapped");
  await act(async () => container.querySelector<HTMLButtonElement>(".playtest-turn-button")!.click());
  expect(cards("Battlefield")[0]?.getAttribute("aria-label")).toBe("Island");
  expect(cards("Hand")).toHaveLength(7);
  expect(container.querySelector(".playtest-turn-button")?.textContent).toBe("2");
  await render(10, true);
  expect(container.textContent).toContain("The deck changed since this game started");
  expect(container.textContent).toContain("Library (2)");
  await press(cards("Hand")[0]!, "z");
  expect(cards("Hand")).toHaveLength(6);
});

it("announces an empty library without changing the hand", async () => {
  await render(7);
  await click("Keep Hand");
  await press(cards("Hand")[0]!, "d");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Library is empty");
  expect(cards("Hand")).toHaveLength(7);
  expect(container.textContent).toContain("Library (0)");
  expect(container.querySelector(".playtest-turn-button")?.textContent).toBe("1");
});

it("taps on a click, flips the hovered card with F, and keeps Exit last and red in the game menu", async () => {
  await render(10);
  await click("Keep Hand");
  await press(cards("Hand")[0]!, "Enter");
  const land = () => cards("Battlefield")[0]!;
  await act(async () => land().click());
  expect(land().getAttribute("aria-label")).toBe("Island, tapped");
  await act(async () => land().click());
  expect(land().getAttribute("aria-label")).toBe("Island");
  await act(async () => land().focus());
  await press(land(), "f");
  expect(land().getAttribute("aria-label")).toBe("Face-down card");
  expect(land().querySelector(".playtest-card-back")).not.toBeNull();
  await press(land(), "f");
  expect(land().getAttribute("aria-label")).toBe("Island");
  await click("Game menu");
  const options = [...container.querySelectorAll(".playtest-menu-options button")];
  expect(options.at(-1)?.textContent).toBe("Exit");
  expect(options.at(-1)?.classList.contains("sheet-option--danger")).toBe(true);
});

it("shows the commander tax only with a commander, counts up on click and down on right click, never below 0", async () => {
  await render(10);
  await click("Keep Hand");
  expect(container.querySelector(".playtest-tax")).toBeNull();
  const [island] = entries(10);
  const commander: DeckEntry = {
    ...island!,
    entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000004"),
    name: "Boss",
    board: "commander",
    quantity: 1,
  };
  await act(async () =>
    root.render(
      <Playtest
        visible
        entries={[island!, commander]}
        deckName="Commander deck"
        onExit={() => {}}
        imageSource={() => undefined}
      />,
    ),
  );
  // The deck changed, so the old game continues; open a fresh one from the menu.
  await click("Game menu");
  await click("New game");
  await click("Keep Hand");
  const tax = () => container.querySelector<HTMLButtonElement>(".playtest-tax")!;
  expect(tax().textContent).toBe("0");
  await act(async () => tax().click());
  await act(async () => tax().click());
  expect(tax().textContent).toBe("2");
  const rightClick = () =>
    act(async () => tax().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  await rightClick();
  await rightClick();
  await rightClick();
  expect(tax().textContent).toBe("0");
});

it("keeps the final mulligan playable by stopping at a seven-card bottom requirement", async () => {
  await render(7);
  for (let count = 0; count < 8; count++) await click("Mulligan");
  expect(button("Mulligan").disabled).toBe(true);
  for (const card of cards()) await act(async () => card.click());
  expect(container.textContent).toContain("Select 7 / 7 cards");
  expect(button("Keep Hand").disabled).toBe(false);
});

it("deals a fresh opening hand when the board is opened again", async () => {
  function Host() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(!open)}>
          Toggle
        </button>
        {open && (
          <Playtest
            visible
            entries={entries(10)}
            deckName="Test deck"
            onExit={() => {}}
            imageSource={() => undefined}
          />
        )}
      </>
    );
  }
  await act(async () => root.render(<Host />));
  await click("Keep Hand");
  expect(container.querySelector(".playtest-mulligan")).toBeNull();
  await click("Toggle");
  await click("Toggle");
  expect(container.querySelector(".playtest-board")).toBeNull();
  expect(container.querySelector(".playtest-mulligan")).not.toBeNull();
  expect(button("Keep Hand").disabled).toBe(false);
});

it("moves a selected pair of hand cards with G and restores both with one Z", async () => {
  await render(10);
  await click("Keep Hand");
  const before = cards("Hand").map((card) => card.dataset.playtestCard);
  expect(before).toHaveLength(7);
  const [first, second] = cards("Hand") as [HTMLButtonElement, HTMLButtonElement];
  for (const card of [first!, second!]) {
    await act(async () =>
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true })),
    );
  }
  expect(first?.getAttribute("data-marked")).toBe("true");
  expect(second?.getAttribute("data-marked")).toBe("true");
  await press(first!, "g");
  expect(cards("Hand")).toHaveLength(5);
  await press(container.querySelector<HTMLElement>(".playtest-name")!, "z");
  expect(cards("Hand")).toHaveLength(7);
  expect(cards("Hand").map((card) => card.dataset.playtestCard)).toEqual(before);
});

it("opens the library menu by right-click and Shift+F10 with the eight labels", async () => {
  await render(10);
  await click("Keep Hand");
  await rightClick(container.querySelector('[aria-label="Library"]')!);
  expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Library actions");
  const expected = [
    "Draw a card",
    "Draw several…",
    "Look at the top cards…",
    "Look at the bottom cards…",
    "Search library",
    "Shuffle",
    "Put top cards into graveyard…",
    "Put top cards into exile…",
  ];
  expect(libraryMenuLabels()).toEqual(expected);
  const menuItems = [...container.querySelectorAll('[role="menu"] [role="menuitem"]')];
  expect(
    menuItems.find((item) => item.firstChild?.textContent === "Draw a card")?.getAttribute("aria-keyshortcuts"),
  ).toBe("D");
  expect(
    menuItems
      .find((item) => item.firstChild?.textContent === "Look at the bottom cards…")
      ?.getAttribute("aria-keyshortcuts"),
  ).toBe("Shift+P");
  const item = container.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]')!;
  await act(async () =>
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
  );
  expect(container.querySelector('[role="menu"]')).toBeNull();
  const libraryCard = cards("Library")[0]!;
  libraryCard.focus();
  await pressWith(libraryCard, { key: "F10", shiftKey: true });
  expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Library actions");
  expect(libraryMenuLabels()).toEqual(expected);
});

it("draws several cards and refuses invalid counts in the number field", async () => {
  await render(12);
  await click("Keep Hand");
  await rightClick(cards("Library")[0]!);
  await click("Draw several…");
  const dialog = container.querySelector(".sheet")!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Draw cards");
  const input = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(input.value).toBe("1");
  expect(input.labels?.[0]?.textContent).toContain("How many cards?");
  const confirm = () => button("Draw") as HTMLButtonElement;
  expect(confirm().disabled).toBe(false);
  for (const invalid of ["0", "1.5", "6"]) {
    await setInput(input, invalid);
    expect(confirm().disabled, invalid).toBe(true);
  }
  await setInput(input, "3");
  expect(confirm().disabled).toBe(false);
  await act(async () => confirm().click());
  expect(cards("Hand")).toHaveLength(10);
  expect(container.querySelector(".sheet")).toBeNull();
  expect(container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent).toBe("Library (2)");
});

it("searches the library, moves a card to hand and keeps the view open", async () => {
  await render(10);
  await click("Keep Hand");
  await rightClick(cards("Library")[0]!);
  await click("Search library");
  const dialog = () => container.querySelector(".sheet")!;
  expect(dialog().querySelector("h2")?.textContent).toBe("Library (3)");
  expect(dialog().querySelector('input[aria-label="Filter by name"], input')?.closest("label")?.textContent).toContain(
    "Filter by name",
  );
  const viewCards = () => [...dialog().querySelectorAll<HTMLButtonElement>("[data-playtest-library-card]")];
  expect(viewCards()).toHaveLength(3);
  expect(viewCards()[0]?.getAttribute("aria-label")).toBe("Island");
  await act(async () => viewCards()[0]!.click());
  await click("Move to hand");
  expect(cards("Hand")).toHaveLength(8);
  expect(viewCards()).toHaveLength(2);
  expect(dialog().querySelector("h2")?.textContent).toBe("Library (2)");
  await click("Close");
  expect(container.querySelector(".sheet")).toBeNull();
  const top = cards("Library")[0];
  expect(top).toBeDefined();
  expect(document.activeElement).toBe(top);
});

it("opens Look at the bottom cards from the menu with a validated count, exact tail order and a clean close", async () => {
  await renderPlaytest(
    namedDeck([
      ["Island", 7],
      ["Goblin", 5],
    ]),
  );
  await click("Keep Hand");
  const order = await readLibraryOrder();
  expect(order).toHaveLength(5);
  await rightClick(cards("Library")[0]!);
  const bottomItem = [...container.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(
    (item) => item.firstChild?.textContent === "Look at the bottom cards…",
  )!;
  expect(bottomItem.getAttribute("aria-keyshortcuts")).toBe("Shift+P");
  await click("Look at the bottom cards…");
  const dialog = container.querySelector<HTMLElement>(".sheet")!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Look at the bottom cards");
  const input = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(input.value).toBe("1");
  expect(document.activeElement).toBe(input);
  const look = () => button("Look") as HTMLButtonElement;
  for (const invalid of ["", "0", "1.5", "6"]) {
    await setInput(input, invalid);
    expect(look().disabled, invalid).toBe(true);
  }
  await setInput(input, "3");
  expect(look().disabled).toBe(false);
  await act(async () => look().click());
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Bottom 3 cards");
  expect(libraryViewIds()).toEqual(order.slice(-3));
  await click("Close");
  expect(container.querySelector(".sheet")).toBeNull();
  expect(container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent).toBe("Library (5)");
  expect(document.activeElement).toBe(cards("Library")[0]);
  expect(await readLibraryOrder()).toEqual(order);
});

it("opens the bottom count with Shift+P only while playing and ignores modifiers, dialogs and text fields", async () => {
  await render(10);
  const openingHeading = container.querySelector<HTMLElement>("[data-playtest-heading]")!;
  await pressWith(openingHeading, { key: "P", shiftKey: true });
  expect(container.querySelector(".sheet")).toBeNull();
  await click("Keep Hand");
  const heading = container.querySelector<HTMLElement>(".playtest-name")!;
  for (const init of [
    { key: "P", shiftKey: true, ctrlKey: true },
    { key: "P", shiftKey: true, metaKey: true },
    { key: "P", shiftKey: true, altKey: true },
    { key: "p", ctrlKey: true },
  ]) {
    await pressWith(heading, init);
    expect(container.querySelector(".sheet"), JSON.stringify(init)).toBeNull();
  }
  await press(heading, "p");
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Look at the top cards");
  await click("Cancel");
  await pressWith(heading, { key: "P", shiftKey: true });
  const dialog = container.querySelector<HTMLElement>(".sheet")!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Look at the bottom cards");
  const input = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
  await pressWith(input, { key: "P", shiftKey: true });
  expect(container.querySelectorAll(".sheet")).toHaveLength(1);
  expect(dialog.querySelector("h2")?.textContent).toBe("Look at the bottom cards");
  await click("Cancel");
  expect(container.querySelector(".sheet")).toBeNull();
  await press(cards("Library")[0]!, "v");
  const search = container.querySelector<HTMLElement>(".sheet")!;
  expect(search.querySelector("h2")?.textContent).toBe("Library (3)");
  const filter = search.querySelector<HTMLInputElement>('input[type="text"]')!;
  await pressWith(filter, { key: "P", shiftKey: true });
  expect(container.querySelectorAll(".sheet")).toHaveLength(1);
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Library (3)");
  await click("Close");
  await click("Game menu");
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Game menu");
  await pressWith(heading, { key: "P", shiftKey: true });
  expect(container.querySelectorAll(".sheet")).toHaveLength(1);
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Game menu");
  await click("Shortcuts");
  expect(container.querySelector(".playtest-shortcuts")?.textContent).toContain("Shift+P");
  expect(container.querySelector(".playtest-shortcuts")?.textContent).toContain("Look at the bottom cards");
  await pressWith(heading, { key: "P", shiftKey: true });
  expect(container.querySelectorAll(".sheet")).toHaveLength(1);
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Playtest shortcuts");
  await click("Close");
  for (let i = 0; i < 3; i++) await press(container.querySelector<HTMLElement>(".playtest-name")!, "d");
  expect(container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent).toBe("Library (0)");
  await pressWith(container.querySelector<HTMLElement>(".playtest-name")!, { key: "P", shiftKey: true });
  expect(container.querySelector(".sheet")).toBeNull();
});

it("keeps duplicate bottom cards ordered on moves and shows empty-view feedback when none remain", async () => {
  await renderPlaytest(
    namedDeck([
      ["Island", 9],
      ["Goblin", 5],
    ]),
  );
  await click("Keep Hand");
  const order = await readLibraryOrder();
  expect(order).toHaveLength(7);
  const tail = order.slice(-3);
  const heading = container.querySelector<HTMLElement>(".playtest-name")!;
  await pressWith(heading, { key: "P", shiftKey: true });
  await setInput(container.querySelector<HTMLInputElement>('.sheet input[type="number"]')!, "3");
  await click("Look");
  const viewCard = (id: string) => libraryViewCards().find((card) => card.dataset.playtestLibraryCard === id)!;
  expect(libraryViewIds()).toEqual(tail);
  const names = libraryViewCards().map((card) => card.getAttribute("aria-label"));
  expect(new Set(names).size).toBeLessThan(names.length);
  await act(async () => viewCard(tail[2]!).click());
  await click("Move to library bottom");
  expect(libraryViewIds()).toEqual(tail);
  await act(async () => viewCard(tail[0]!).click());
  await click("Move to library bottom");
  expect(libraryViewIds()).toEqual([tail[1], tail[2], tail[0]]);
  await act(async () => viewCard(tail[1]!).click());
  await click("Move to library top");
  expect(libraryViewIds()).toEqual([tail[2], tail[0]]);
  await act(async () => viewCard(tail[2]!).click());
  await click("Move to hand");
  expect(libraryViewIds()).toEqual([tail[0]]);
  expect(cards("Hand")).toHaveLength(8);
  await act(async () => viewCard(tail[0]!).click());
  await click("Move to graveyard");
  expect(libraryViewIds()).toEqual([]);
  expect(container.querySelector(".sheet")?.textContent).toContain("No cards remain in this view.");
  expect(container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent).toBe("Library (5)");
});

it("returns focus to the heading when the last library card leaves the bottom view", async () => {
  await render(8);
  await click("Keep Hand");
  const heading = container.querySelector<HTMLElement>(".playtest-name")!;
  await pressWith(heading, { key: "P", shiftKey: true });
  await click("Look");
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Bottom card");
  expect(libraryViewIds()).toHaveLength(1);
  await act(async () => libraryViewCards()[0]!.click());
  await click("Move to hand");
  expect(libraryViewIds()).toEqual([]);
  expect(container.querySelector(".sheet")?.textContent).toContain("The library is empty.");
  await click("Close");
  expect(container.querySelector(".sheet")).toBeNull();
  expect(document.activeElement).toBe(container.querySelector("[data-playtest-heading]"));
});

it("keeps Undo history across looking and closing, and Undo restores the bottom order", async () => {
  await render(10);
  await click("Keep Hand");
  const original = await readLibraryOrder();
  expect(original).toHaveLength(3);
  const heading = () => container.querySelector<HTMLElement>(".playtest-name")!;
  const libraryCount = () => container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent;
  await press(heading(), "d");
  expect(cards("Hand")).toHaveLength(8);
  expect(libraryCount()).toBe("Library (2)");
  const topLibraryCard = cards("Library")[0]!;
  topLibraryCard.focus();
  await pressWith(topLibraryCard, { key: "P", shiftKey: true });
  await setInput(container.querySelector<HTMLInputElement>('.sheet input[type="number"]')!, "2");
  await click("Look");
  expect(container.querySelector(".sheet h2")?.textContent).toBe("Bottom 2 cards");
  expect(libraryViewIds()).toEqual(original.slice(1));
  await click("Close");
  expect(container.querySelector(".sheet")).toBeNull();
  expect(libraryCount()).toBe("Library (2)");
  expect(document.activeElement).toBe(cards("Library")[0]);
  await press(heading(), "z");
  expect(cards("Hand")).toHaveLength(7);
  expect(libraryCount()).toBe("Library (3)");
  expect(await readLibraryOrder()).toEqual(original);
  await pressWith(heading(), { key: "P", shiftKey: true });
  await setInput(container.querySelector<HTMLInputElement>('.sheet input[type="number"]')!, "2");
  await click("Look");
  const tail = original.slice(-2);
  expect(libraryViewIds()).toEqual(tail);
  await act(async () => libraryViewCards()[0]!.click());
  await click("Move to library bottom");
  expect(libraryViewIds()).toEqual([tail[1], tail[0]]);
  await click("Close");
  await press(heading(), "z");
  expect(await readLibraryOrder()).toEqual(original);
});

it("filters the inspected library by name, type and mana value, including multi-types and unknown facts", async () => {
  const { list, factsByEntry } = typedDeck([
    ["Golem", 8, "Artifact Creature — Golem", 3],
    ["Bolt", 8, "Instant", 0],
    ["Dragon", 8, "Creature — Dragon", 7],
    ["Dawn", 8, "Creature — Human // Land", 2],
    ["Mystery", 8, null, null],
  ]);
  await renderPlaytest(list, undefined, factsByEntry);
  await click("Keep Hand");
  await openLibrarySearch();
  const dialog = () => container.querySelector(".sheet")!;
  expect(dialog().querySelector("h2")?.textContent).toBe("Library (33)");
  const viewCards = () => [...dialog().querySelectorAll<HTMLButtonElement>("[data-playtest-library-card]")];
  const names = () => libraryViewCards().map((card) => card.getAttribute("aria-label")!);
  const tally = () =>
    names().reduce<Record<string, number>>((counts, name) => {
      counts[name] = (counts[name] ?? 0) + 1;
      return counts;
    }, {});
  const count = () => dialog().querySelector(".playtest-library-count")?.textContent;
  const initialIds = libraryViewIds();
  expect(initialIds).toHaveLength(33);
  expect(count()).toBe("Showing 33 of 33 cards");
  const golem = tally().Golem!;
  const bolt = tally().Bolt!;
  const dragon = tally().Dragon!;
  const dawn = tally().Dawn!;
  const mystery = tally().Mystery!;
  expect(golem * bolt * dragon * dawn * mystery).toBeGreaterThan(0);
  const type = () => libraryField<HTMLSelectElement>("Card type");
  const mana = () => libraryField<HTMLSelectElement>("Mana value");
  const nameInput = () => libraryField<HTMLInputElement>("Filter by name");
  const clear = async () => act(async () => button("Clear filters").click());

  // Artifact and Creature both match Artifact Creature; Land matches neither Dawn's front face nor its back face.
  await choose(type(), "Artifact");
  expect(tally()).toEqual({ Golem: golem });
  expect(count()).toBe(`Showing ${golem} of 33 cards`);
  await choose(type(), "Creature");
  expect(tally()).toEqual({ Golem: golem, Dragon: dragon, Dawn: dawn });
  expect(count()).toBe(`Showing ${golem + dragon + dawn} of 33 cards`);
  await choose(type(), "Land");
  expect(viewCards()).toHaveLength(0);
  expect(dialog().textContent).toContain("No card matches.");
  expect(count()).toBe("Showing 0 of 33 cards");
  await clear();
  expect(libraryViewIds()).toEqual(initialIds);
  expect(count()).toBe("Showing 33 of 33 cards");
  expect(type().value).toBe("");
  expect(mana().value).toBe("");
  expect(nameInput().value).toBe("");

  // Known numeric mana values match exactly 0..6 and 7+; missing values never match an active mana filter.
  await choose(mana(), "0");
  expect(tally()).toEqual({ Bolt: bolt });
  expect(count()).toBe(`Showing ${bolt} of 33 cards`);
  await clear();
  await choose(mana(), "7+");
  expect(tally()).toEqual({ Dragon: dragon });
  await choose(mana(), "3");
  expect(tally()).toEqual({ Golem: golem });
  await clear();
  await choose(mana(), "2");
  expect(tally()).toEqual({ Dawn: dawn });

  // Name, type and mana filters combine on the same inspected cards.
  await setInput(nameInput(), "dragon");
  await choose(type(), "Creature");
  await choose(mana(), "7+");
  expect(tally()).toEqual({ Dragon: dragon });
  await choose(type(), "Instant");
  expect(viewCards()).toHaveLength(0);
  expect(dialog().textContent).toContain("No card matches.");
  expect(count()).toBe("Showing 0 of 33 cards");

  // Unknown facts stay visible unfiltered and under the name match, but never satisfy type or mana filters.
  await clear();
  await setInput(nameInput(), "myst");
  expect(tally()).toEqual({ Mystery: mystery });
  await choose(type(), "Creature");
  expect(viewCards()).toHaveLength(0);
  await choose(type(), "");
  await choose(mana(), "0");
  expect(viewCards()).toHaveLength(0);
  await clear();
  expect(libraryViewIds()).toEqual(initialIds);
});

it("filters only the inspected bottom cards, keeps duplicate copies ordered on moves, and clears without changing state or Undo", async () => {
  const { list, factsByEntry } = typedDeck([
    ["Goblin", 12, "Creature — Goblin", 1],
    ["Island", 4, "Basic Land — Island", 0],
  ]);
  await renderPlaytest(list, undefined, factsByEntry);
  await click("Keep Hand");
  const order = await readLibraryOrder();
  expect(order).toHaveLength(9);
  const goblinEntryId = list[0]!.entryId;
  const heading = container.querySelector<HTMLElement>(".playtest-name")!;
  await pressWith(heading, { key: "P", shiftKey: true });
  await setInput(container.querySelector<HTMLInputElement>('.sheet input[type="number"]')!, "6");
  await click("Look");
  const dialog = () => container.querySelector(".sheet")!;
  const count = () => dialog().querySelector(".playtest-library-count")?.textContent;
  const tail = order.slice(-6);
  expect(libraryViewIds()).toEqual(tail);
  expect(dialog().querySelector("h2")?.textContent).toBe("Bottom 6 cards");
  expect(count()).toBe("Showing 6 of 6 cards");
  const tailGoblins = tail.filter((id) => id.startsWith(`${goblinEntryId}#`));
  expect(tailGoblins.length).toBeGreaterThanOrEqual(2);

  // The filter counts only the six inspected cards, never the rest of the library.
  await choose(libraryField<HTMLSelectElement>("Card type"), "Creature");
  expect(libraryViewIds()).toEqual(tailGoblins);
  expect(count()).toBe(`Showing ${tailGoblins.length} of 6 cards`);
  for (const id of libraryViewIds()) expect(tail).toContain(id);
  const viewCard = (id: string) => libraryViewCards().find((card) => card.dataset.playtestLibraryCard === id)!;

  // Two copies of the same entry stay distinct and ordered while filtered: bottom reorders, hand removes.
  await act(async () => viewCard(tailGoblins[0]!).click());
  await click("Move to library bottom");
  expect(libraryViewIds()).toEqual([...tailGoblins.slice(1), tailGoblins[0]]);
  expect(count()).toBe(`Showing ${tailGoblins.length} of 6 cards`);
  expect(dialog().querySelector("h2")?.textContent).toBe("Bottom 6 cards");
  await act(async () => viewCard(tailGoblins[1]!).click());
  await click("Move to hand");
  expect(libraryViewIds()).toEqual([...tailGoblins.slice(2), tailGoblins[0]]);
  expect(count()).toBe(`Showing ${tailGoblins.length - 1} of 5 cards`);
  expect(cards("Hand")).toHaveLength(8);

  // Clearing restores the remaining view in order and adds no game move or Undo step.
  await act(async () => button("Clear filters").click());
  const remaining = tail.filter((id) => id !== tailGoblins[1]);
  expect(libraryViewIds()).toEqual([...remaining.filter((id) => id !== tailGoblins[0]), tailGoblins[0]]);
  expect(count()).toBe("Showing 5 of 5 cards");
  await click("Close");
  expect(container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent).toBe("Library (8)");
  await press(container.querySelector<HTMLElement>(".playtest-name")!, "z");
  expect(cards("Hand")).toHaveLength(7);
  expect(container.querySelector(".playtest-zone[data-zone='library'] h3")?.textContent).toBe("Library (9)");
  await press(container.querySelector<HTMLElement>(".playtest-name")!, "z");
  expect(await readLibraryOrder()).toEqual(order);
});

it("stacks a card behind another through the menu pick mode and detaches it again", async () => {
  await render(10);
  await click("Keep Hand");
  for (let i = 0; i < 2; i++) await press(cards("Hand").at(-1)!, "Enter");
  const fieldCards = () => cards("Battlefield");
  expect(fieldCards()).toHaveLength(2);
  const [first, second] = fieldCards() as [HTMLButtonElement, HTMLButtonElement];
  const firstId = first.dataset.playtestCard!;
  const secondId = second.dataset.playtestCard!;
  await rightClick(first);
  await click("Stack behind…");
  expect(container.querySelector(".playtest-notice")?.textContent).toBe(
    "Choose the card to stack behind. Esc cancels.",
  );
  await press(container.querySelector<HTMLElement>(".playtest-name")!, "Escape");
  expect(container.querySelector(".playtest-notice")?.textContent).not.toContain("Esc cancels");
  expect(container.querySelector(".playtest-board")).not.toBeNull();
  await rightClick(first);
  await click("Stack behind…");
  await act(async () => second.click());
  const attached = () => container.querySelector<HTMLButtonElement>(`[data-playtest-card="${firstId}"]`)!;
  expect(attached().getAttribute("aria-label")).toBe("Island, stacked behind Island");
  expect(attached().parentElement?.getAttribute("style") ?? "").toMatch(/--card-z/);
  await rightClick(attached());
  expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Island actions");
  await click("Detach");
  expect(attached().getAttribute("aria-label")).toBe("Island");
  expect(
    container.querySelector<HTMLButtonElement>(`[data-playtest-card="${secondId}"]`)?.getAttribute("aria-label"),
  ).toBe("Island");
});

const knownOracleId = oracleIdSchema.parse("10000000-0000-4000-8000-000000000010");

function knownEntries(quantity: number): DeckEntry[] {
  return entries(quantity).map((entry) => ({ ...entry, identity: { state: "known", oracleId: knownOracleId } }));
}

async function renderPlaytest(
  list: DeckEntry[],
  tokens?: readonly DeckTokenCard[],
  factsByEntry?: ReadonlyMap<string, DeckEntryFacts>,
) {
  await act(async () =>
    root.render(
      <Playtest
        visible
        entries={list}
        tokens={tokens}
        factsByEntry={factsByEntry}
        deckName="Test deck"
        onExit={() => {}}
        imageSource={() => undefined}
      />,
    ),
  );
}

async function startPlaying(quantity = 10) {
  await render(quantity);
  await click("Keep Hand");
}

async function openTokenDialog() {
  const heading = container.querySelector<HTMLElement>("[data-playtest-heading]")!;
  await press(heading, "c");
  expect(container.querySelector(".sheet.playtest-token-dialog")?.querySelector("h2")?.textContent).toBe(
    "Create token",
  );
}

function dialogField<T extends HTMLInputElement | HTMLSelectElement>(label: string): T {
  const sheet = container.querySelector(".sheet.playtest-token-dialog")!;
  const match = [...sheet.querySelectorAll<HTMLElement>("label")].find(
    (item) => item.firstElementChild?.textContent === label,
  );
  if (!match) throw new Error(`Missing field: ${label}`);
  return match.querySelector<T>("input, select")!;
}

async function fillCustomToken(name: string, power = "", toughness = "", color = "colorless") {
  await setInput(dialogField<HTMLInputElement>("Name"), name);
  await setInput(dialogField<HTMLInputElement>("Power"), power);
  await setInput(dialogField<HTMLInputElement>("Toughness"), toughness);
  await act(async () => {
    const select = dialogField<HTMLSelectElement>("Color");
    select.value = color;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const tokenDialog = () => container.querySelector<HTMLElement>(".sheet.playtest-token-dialog");

it("opens the table menu on the bare table and not on a card", async () => {
  await startPlaying();
  await press(cards("Hand")[0]!, "Enter");
  const board = container.querySelector<HTMLElement>(".playtest-board")!;
  await rightClick(board);
  expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Table actions");
  expect(libraryMenuLabels()).toEqual(["Next turn", "Untap all", "Create token…"]);
  const item = container.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]')!;
  await act(async () =>
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
  );
  expect(container.querySelector('[role="menu"]')).toBeNull();
  await rightClick(container.querySelector('[aria-label="Battlefield"]')!);
  expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Table actions");
  await act(async () =>
    container
      .querySelector('[role="menu"] [role="menuitem"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
  );
  expect(container.querySelector('[role="menu"]')).toBeNull();
  await rightClick(cards("Battlefield")[0]!);
  expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Island actions");
  expect(container.querySelector('[aria-label="Table actions"]')).toBeNull();
});

it("creates a deck token with one click from the mocked deck-tokens response", async () => {
  const response: DeckTokensResponse = {
    tokens: [
      {
        relatedScryfallId: "30000000-0000-4000-8000-000000000001",
        name: "Soldier",
        typeLine: "Token Creature — Soldier",
        image: { printingId: "30000000-0000-4000-8000-000000000001", faceIndex: 0 },
        creators: [{ oracleId: knownOracleId, name: "Island" }],
      },
    ],
  };
  const fetchMock = vi.fn(async () => Response.json(response));
  vi.stubGlobal("fetch", fetchMock);
  await renderPlaytest(knownEntries(10));
  await act(async () => {});
  await click("Keep Hand");
  await openTokenDialog();
  await act(async () => {});
  expect(fetchMock).toHaveBeenCalledWith("/api/cards/deck-tokens?oracleIds=" + knownOracleId, expect.any(Object));
  const pick = container.querySelector<HTMLButtonElement>('.playtest-token-pick[aria-label="Soldier"]')!;
  expect(pick).not.toBeNull();
  expect(pick.querySelector("img")?.getAttribute("src")).toBe(
    "/api/images/30000000-0000-4000-8000-000000000001/0/normal",
  );
  expect(document.activeElement).toBe(pick);
  await act(async () => pick.click());
  expect(tokenDialog()).toBeNull();
  const token = cards("Battlefield")[0]!;
  expect(token.getAttribute("aria-label")).toBe("Soldier, token");
  expect(container.querySelector(".playtest-notice")?.textContent).toBe("Created a Soldier token.");
  expect(document.activeElement).toBe(token);
});

it("creates a custom Soldier 1/1 white token and disables the button with only Power filled", async () => {
  await startPlaying();
  await openTokenDialog();
  await fillCustomToken("Soldier", "1");
  expect(container.textContent).toContain("Fill in both power and toughness, or leave both empty.");
  expect((button("Create token") as HTMLButtonElement).disabled).toBe(true);
  await fillCustomToken("Soldier", "1", "1", "white");
  expect((button("Create token") as HTMLButtonElement).disabled).toBe(false);
  await click("Create token");
  expect(tokenDialog()).toBeNull();
  const token = cards("Battlefield")[0]!;
  expect(token.getAttribute("aria-label")).toBe("Soldier, token");
  expect(token.textContent).toContain("Soldier");
  expect(token.textContent).toContain("1/1");
  expect(token.querySelector(".playtest-token-face--white")).not.toBeNull();
  expect(container.querySelector(".playtest-notice")?.textContent).toBe("Created a Soldier token.");
});

it("shows the token loading failure sentence and still creates a custom token", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "down" }, { status: 503 })),
  );
  await renderPlaytest(knownEntries(10));
  await act(async () => {});
  await click("Keep Hand");
  await openTokenDialog();
  await act(async () => {});
  expect(tokenDialog()?.querySelector('[role="status"]')?.textContent).toBe(
    "This deck's tokens could not be loaded. You can still make a custom token.",
  );
  await fillCustomToken("Goblin", "2", "2", "red");
  await act(async () => (button("Create token") as HTMLButtonElement).click());
  expect(tokenDialog()).toBeNull();
  expect(cards("Battlefield")[0]?.getAttribute("aria-label")).toBe("Goblin, token");
});

it("copies a battlefield card with X and removes the copy with Z", async () => {
  await startPlaying();
  await press(cards("Hand")[0]!, "Enter");
  const original = cards("Battlefield")[0]!;
  expect(original.getAttribute("aria-label")).toBe("Island");
  await press(original, "x");
  expect(cards("Battlefield")).toHaveLength(2);
  const copy = container.querySelector<HTMLButtonElement>('[data-playtest-card="token#1"]')!;
  expect(copy.getAttribute("aria-label")).toBe("Island, token");
  expect(copy.querySelector(".playtest-token-tag")?.textContent).toBe("Token");
  expect(container.querySelector(".playtest-notice")?.textContent).toBe("Created a token copy of Island.");
  expect(document.activeElement).toBe(copy);
  await press(copy, "z");
  expect(cards("Battlefield")).toHaveLength(1);
  expect(container.querySelector('[data-playtest-card="token#1"]')).toBeNull();
});

it("places a token copy half a card right and skips a spot already occupied", async () => {
  await startPlaying();
  await press(cards("Hand")[0]!, "Enter");
  const field = container.querySelector<HTMLElement>(".playtest-battlefield")!;
  field.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 1000, height: 700, right: 1000, bottom: 700, x: 0, y: 0 }) as DOMRect;
  const card = cards("Battlefield")[0]!;
  Object.defineProperty(card, "offsetWidth", { configurable: true, value: 100 });
  await press(card, "x");
  const first = container.querySelector<HTMLElement>('[data-playtest-card="token#1"]')!.parentElement!;
  expect(parseFloat(first.style.left)).toBeCloseTo(15, 3);
  expect(parseFloat(first.style.top)).toBeCloseTo(20, 3);
  await rightClick(card);
  expect(libraryMenuLabels()).toContain("Make token copy");
  await click("Make token copy");
  const second = container.querySelector<HTMLElement>('[data-playtest-card="token#2"]')!.parentElement!;
  expect(parseFloat(second.style.left)).toBeCloseTo(20, 3);
  expect(parseFloat(second.style.top)).toBeCloseTo(20, 3);
});

it("shows Remove tokens for two selected tokens and removes both with G, undone by one Z", async () => {
  await startPlaying();
  await openTokenDialog();
  await fillCustomToken("Soldier", "1", "1", "white");
  await click("Create token");
  await openTokenDialog();
  await fillCustomToken("Goblin", "2", "2", "red");
  await click("Create token");
  const [first, second] = cards("Battlefield") as [HTMLButtonElement, HTMLButtonElement];
  for (const card of [first, second]) {
    await act(async () =>
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true })),
    );
  }
  expect(first.getAttribute("data-marked")).toBe("true");
  expect(second.getAttribute("data-marked")).toBe("true");
  await rightClick(first);
  expect(libraryMenuLabels()).toContain("Remove tokens");
  expect(libraryMenuLabels()).not.toContain("Move to graveyard");
  const item = container.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]')!;
  await act(async () =>
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
  );
  await press(first, "g");
  expect(cards("Battlefield")).toHaveLength(0);
  expect(container.querySelector(".playtest-notice")?.textContent).toBe("2 tokens removed.");
  await press(container.querySelector<HTMLElement>(".playtest-name")!, "z");
  expect(cards("Battlefield")).toHaveLength(2);
});

it("shuffles with R only while the library is hovered or focused", async () => {
  await render(10);
  await click("Keep Hand");
  const status = () => container.querySelector(".playtest-notice")?.textContent;
  expect(status()).not.toBe("Library shuffled.");
  await press(cards("Hand")[0]!, "r");
  expect(status()).not.toBe("Library shuffled.");
  await press(cards("Library")[0]!, "r");
  expect(status()).toBe("Library shuffled.");
});
