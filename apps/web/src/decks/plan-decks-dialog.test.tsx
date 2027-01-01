// @vitest-environment happy-dom
import { deckIdSchema, type DeckPlanCard, type DeckPlanResponse, oracleIdSchema } from "@mtg-tool/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanDecksDialog, type PlanDecksDialogDeck } from "./plan-decks-dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = (n: number) => deckIdSchema.parse(`10000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
const oracleId = (n: number) => oracleIdSchema.parse(`40000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
const deck = (n: number, title: string, registered = false): PlanDecksDialogDeck => ({
  deckId: deckId(n),
  title,
  registered,
});
const alpha = deck(1, "Alpha");
const bravo = deck(2, "Bravo");
const charlie = deck(3, "Charlie");
const registeredDeck = deck(9, "Forge", true);

const card = (n: number, name: string, overrides: Partial<DeckPlanCard> = {}): DeckPlanCard => ({
  oracleId: oracleId(n),
  name,
  have: 0,
  need: 1,
  missing: 1,
  unitPrice: null,
  cost: null,
  decks: [{ deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 }],
  ...overrides,
});

function emptyGroup(): DeckPlanResponse["shared"] {
  return { cards: [], missingCopies: 0, cost: null, unpricedCards: 0 };
}

function makePlan(selected: PlanDecksDialogDeck[], overrides: Partial<DeckPlanResponse> = {}): DeckPlanResponse {
  return {
    decks: selected.map(({ deckId: id, title }) => ({ deckId: id, title })),
    shared: emptyGroup(),
    other: emptyGroup(),
    unmatchedDeckEntries: 0,
    unmatchedLotCopies: 0,
    basicLandsSkipped: 0,
    pricesFrom: null,
    ...overrides,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const settle = async (times = 12) => {
  for (let index = 0; index < times; index += 1)
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
};

let container: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

async function mountDialog(
  decks: PlanDecksDialogDeck[],
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => fetchImpl(input, init)),
  );
  const onClose = vi.fn();
  root = createRoot(container);
  await act(async () => root!.render(<PlanDecksDialog decks={decks} onClose={onClose} />));
  return { onClose };
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === label);
const buttonByLabel = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.getAttribute("aria-label") === label,
  );
const checkbox = (labelText: string) =>
  [...container.querySelectorAll<HTMLLabelElement>("label")]
    .find((label) => label.textContent?.trim() === labelText)
    ?.querySelector<HTMLInputElement>('input[type="checkbox"]');

describe("Plan decks together", () => {
  it("shows the exact plural sentence, rows, closed second part and copies both lists", async () => {
    const sharedCards = [
      card(1, "Shared Gem", {
        have: 1,
        need: 3,
        missing: 2,
        unitPrice: "12.00",
        cost: "24.00",
        decks: [
          { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 1 },
          { deckId: bravo.deckId, title: bravo.title, quantity: 2, gets: 0 },
        ],
      }),
      card(2, "Unpriced Gem", {
        have: 0,
        need: 2,
        missing: 2,
        decks: [
          { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
          { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
        ],
      }),
    ];
    const otherCards = [
      card(3, "Other Scroll", {
        have: 0,
        need: 2,
        missing: 2,
        unitPrice: "1.25",
        cost: "2.50",
        decks: [{ deckId: alpha.deckId, title: alpha.title, quantity: 2, gets: 0 }],
      }),
    ];
    const plan = makePlan([alpha, bravo], {
      shared: { cards: sharedCards, missingCopies: 4, cost: "24.00", unpricedCards: 1 },
      other: { cards: otherCards, missingCopies: 2, cost: "2.50", unpricedCards: 0 },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(plan)),
    );
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo, registeredDeck]} onClose={() => {}} />));
    await settle();
    expect(container.querySelector("h2")?.textContent).toBe("Plan decks together");
    expect(container.querySelector("h3")?.textContent).toBe("Decks to plan");
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
    expect(text()).toContain("Registered decks keep their own copies and are not counted.");
    expect(text()).toContain(
      "2 cards are wanted by more decks than you have copies for. 4 more copies would cost at least $24.00, 1 card has no price.",
    );
    const rows = [...container.querySelectorAll(".plan-decks-row")];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("Shared Gem");
    expect(rows[0]!.textContent).toContain("Goes to Alpha · Missing in Bravo ×2");
    expect(rows[0]!.textContent).toContain("Have 1, need 3");
    expect(rows[0]!.textContent).toContain("$24.00");
    expect(rows[1]!.textContent).toContain("Unpriced Gem");
    expect(rows[1]!.textContent).toContain("Missing in Alpha; Bravo");
    expect(rows[1]!.textContent).not.toContain("Goes to");
    expect(rows[1]!.textContent).toContain("No price");
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("1 other card you still need, about $2.50");
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await act(async () => button("Copy list")!.click());
    expect(writeText).toHaveBeenCalledWith("2 Shared Gem\n2 Unpriced Gem\n2 Other Scroll");
  });

  it("uses singular sentences and reports unmatched entries and lots", async () => {
    const plan = makePlan([alpha, bravo], {
      shared: {
        cards: [
          card(1, "Shared Gem", {
            have: 1,
            need: 2,
            missing: 1,
            unitPrice: "12.00",
            cost: "12.00",
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
        ],
        missingCopies: 1,
        cost: "12.00",
        unpricedCards: 0,
      },
      other: {
        cards: [
          card(3, "Other Scroll", {
            have: 0,
            need: 1,
            missing: 1,
            unitPrice: "1.25",
            cost: "1.25",
          }),
        ],
        missingCopies: 1,
        cost: "1.25",
        unpricedCards: 0,
      },
      unmatchedDeckEntries: 1,
      unmatchedLotCopies: 1,
    });
    await mountDialog([alpha, bravo], () => json(plan));
    await settle();
    expect(text()).toContain(
      "1 card is wanted by more decks than you have copies for. 1 more copy would cost about $12.00.",
    );
    expect(text()).toContain("1 other card you still need, about $1.25");
    expect(text()).toContain("1 deck entry could not be matched to a card.");
    expect(text()).toContain("1 copy in your binders could not be matched to a card.");
  });

  it("uses singular unpriced wording without a zero cost", async () => {
    const plan = makePlan([alpha, bravo], {
      shared: {
        cards: [
          card(1, "Shared Gem", {
            have: 0,
            need: 2,
            missing: 1,
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
        ],
        missingCopies: 1,
        cost: null,
        unpricedCards: 1,
      },
    });
    await mountDialog([alpha, bravo], () => json(plan));
    await settle();
    expect(text()).toContain("1 card is wanted by more decks than you have copies for. 1 more copy. No prices yet.");
    expect(text()).not.toContain("$0.00");
  });

  it("says what the totals leave out when shared and other cards have no price", async () => {
    const plan = makePlan([alpha, bravo], {
      shared: {
        cards: [
          card(1, "Shared Gem", {
            have: 0,
            need: 2,
            missing: 2,
            unitPrice: "11.55",
            cost: "23.10",
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
          card(2, "Unpriced Gem", {
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
          card(4, "Another Unpriced Gem", {
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
        ],
        missingCopies: 4,
        cost: "23.10",
        unpricedCards: 2,
      },
      other: {
        cards: [
          card(3, "Other Scroll", { cost: "23.10", unitPrice: "23.10" }),
          card(5, "Other Unpriced Scroll"),
          card(6, "Another Unpriced Scroll"),
        ],
        missingCopies: 3,
        cost: "23.10",
        unpricedCards: 2,
      },
    });
    await mountDialog([alpha, bravo], () => json(plan));
    await settle();
    expect(text()).toContain("4 more copies would cost at least $23.10, 2 cards have no price.");
    expect(text()).toContain("3 other cards you still need, at least $23.10, 2 cards have no price");
    expect(text()).not.toContain("of them has no price");
  });

  it("says no prices yet when the shared and other groups have no priced cards", async () => {
    const plan = makePlan([alpha, bravo], {
      shared: {
        cards: [
          card(1, "Shared Gem", {
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
          card(2, "Unpriced Gem", {
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
            ],
          }),
        ],
        missingCopies: 4,
        cost: null,
        unpricedCards: 2,
      },
      other: {
        cards: [card(3, "Other Scroll"), card(4, "Other Charm"), card(5, "Other Scroll Two")],
        missingCopies: 3,
        cost: null,
        unpricedCards: 3,
      },
    });
    await mountDialog([alpha, bravo], () => json(plan));
    await settle();
    expect(text()).toContain("4 more copies. No prices yet.");
    expect(text()).toContain("3 other cards you still need, no prices yet");
    expect(text()).not.toContain("$0.00");
  });

  it("shows the basic lands and price date notes in order", async () => {
    const pricesFrom = "2026-12-25T12:00:00.000Z";
    const expectedDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(pricesFrom));
    await mountDialog([alpha, bravo], () => json(makePlan([alpha, bravo], { basicLandsSkipped: 34, pricesFrom })));
    await settle();
    const notes = [...container.querySelectorAll(".plan-decks-note")].map((note) => note.textContent);
    expect(notes).toEqual(["Basic lands not counted: 34", `Prices from ${expectedDate}`]);
  });

  it("hides the basic lands and price date notes when they do not apply", async () => {
    await mountDialog([alpha, bravo], () => json(makePlan([alpha, bravo])));
    await settle();
    expect(text()).not.toContain("Basic lands not counted");
    expect(text()).not.toContain("Prices from");
  });

  it("hides the basic lands note without skipped basics and the price date note without prices", async () => {
    const plan = makePlan([alpha, bravo], { pricesFrom: "2026-12-25T12:00:00.000Z" });
    await mountDialog([alpha, bravo], () => json(plan));
    await settle();
    expect(text()).not.toContain("Basic lands not counted");
    expect(text()).toContain("Prices from");
    await act(async () => root!.unmount());
    root = undefined;
    container.innerHTML = "";
    await mountDialog([alpha, bravo], () => json(makePlan([alpha, bravo], { basicLandsSkipped: 7, pricesFrom: null })));
    await settle();
    expect(text()).toContain("Basic lands not counted: 7");
    expect(text()).not.toContain("Prices from");
  });

  it("shows the enough-copies empty state", async () => {
    await mountDialog([alpha, bravo], () => json(makePlan([alpha, bravo])));
    await settle();
    expect(text()).toContain("You have enough copies for all of these decks.");
    expect(container.querySelector(".plan-decks-row")).toBeNull();
    expect(button("Copy list")).toBeUndefined();
  });

  it("unticking to one deck shows Choose at least two decks and does not refetch", async () => {
    const fetchMock = vi.fn(async () => json(makePlan([alpha, bravo])));
    vi.stubGlobal("fetch", fetchMock);
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo]} onClose={() => {}} />));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const checkbox = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!;
    await act(async () => checkbox.click());
    expect(text()).toContain("Choose at least two decks.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says the limit instead of asking when more than 100 decks are chosen", async () => {
    await mountDialog(
      Array.from({ length: 101 }, (_, index) => deck(index + 100, `Deck ${index}`)),
      () => json(makePlan([])),
    );
    await settle();
    expect(text()).toContain("Choose at most 100 decks.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores a late answer for an old choice", async () => {
    let resolveOld!: (response: Response) => void;
    let resolveNew!: (response: Response) => void;
    const urls: string[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes(charlie.deckId))
        return new Promise<Response>((resolve) => {
          resolveOld = resolve;
        });
      return new Promise<Response>((resolve) => {
        resolveNew = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo, charlie]} onClose={() => {}} />));
    await settle();
    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => checkboxes[2]!.click());
    await settle();
    expect(urls).toHaveLength(2);
    expect(urls[1]).not.toContain(charlie.deckId);
    resolveNew(
      json(
        makePlan([alpha, bravo], {
          shared: {
            cards: [
              card(1, "New Plan Card", {
                have: 0,
                need: 2,
                missing: 2,
                decks: [
                  { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
                  { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
                ],
              }),
            ],
            missingCopies: 2,
            cost: null,
            unpricedCards: 1,
          },
        }),
      ),
    );
    await settle();
    expect(text()).toContain("New Plan Card");
    resolveOld(
      json(
        makePlan([alpha, bravo, charlie], {
          shared: {
            cards: [
              card(2, "Old Plan Card", {
                have: 0,
                need: 3,
                missing: 3,
                decks: [
                  { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 0 },
                  { deckId: bravo.deckId, title: bravo.title, quantity: 1, gets: 0 },
                  { deckId: charlie.deckId, title: charlie.title, quantity: 1, gets: 0 },
                ],
              }),
            ],
            missingCopies: 3,
            cost: null,
            unpricedCards: 1,
          },
        }),
      ),
    );
    await settle();
    expect(text()).toContain("New Plan Card");
    expect(text()).not.toContain("Old Plan Card");
  });

  it("shows loading and an error with Try again that retries", async () => {
    let resolveFirst!: (response: Response) => void;
    let calls = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      if (calls === 1)
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      return Promise.resolve(json(makePlan([alpha, bravo])));
    });
    vi.stubGlobal("fetch", fetchMock);
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo]} onClose={() => {}} />));
    expect(text()).toContain("Loading deck plan…");
    resolveFirst(json({ error: "Plan failed" }, 503));
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Plan failed");
    const retry = button("Try again")!;
    await act(async () => retry.click());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(text()).toContain("You have enough copies for all of these decks.");
  });

  it("closes on Escape cancel and returns focus to the opener", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open plan
          </button>
          {open && <PlanDecksDialog decks={[alpha, bravo]} onClose={() => setOpen(false)} />}
        </>
      );
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(makePlan([alpha, bravo]))),
    );
    root = createRoot(container);
    await act(async () => root!.render(<Harness />));
    const opener = button("Open plan")!;
    await act(async () => {
      opener.focus();
      opener.click();
    });
    await settle();
    const dialog = container.querySelector("dialog")!;
    expect(dialog).not.toBeNull();
    await act(async () => {
      dialog.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("moves decks in the request order, disables the ends and keeps focus", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        const ids = new URL(url, "http://127.0.0.1").searchParams.getAll("deckId");
        const ordered = ids.map((id) => [alpha, bravo, charlie].find((deck) => deck.deckId === id)!);
        return json(makePlan(ordered));
      }),
    );
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo, charlie]} onClose={() => {}} />));
    await settle();
    expect(text()).toContain("Copies go to the decks from top to bottom.");
    expect(buttonByLabel("Move Alpha up")!.disabled).toBe(true);
    expect(buttonByLabel("Move Alpha down")!.disabled).toBe(false);
    expect(buttonByLabel("Move Charlie down")!.disabled).toBe(true);
    const upCharlie = buttonByLabel("Move Charlie up")!;
    await act(async () => {
      upCharlie.focus();
      upCharlie.click();
    });
    await settle();
    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]!, "http://127.0.0.1").searchParams.getAll("deckId")).toEqual([
      alpha.deckId,
      charlie.deckId,
      bravo.deckId,
    ]);
    const movedUpCharlie = buttonByLabel("Move Charlie up")!;
    expect(movedUpCharlie.disabled).toBe(false);
    expect(document.activeElement).toBe(movedUpCharlie);
    await act(async () => movedUpCharlie.click());
    await settle();
    expect(urls).toHaveLength(3);
    expect(new URL(urls[2]!, "http://127.0.0.1").searchParams.getAll("deckId")).toEqual([
      charlie.deckId,
      alpha.deckId,
      bravo.deckId,
    ]);
    expect(buttonByLabel("Move Charlie up")!.disabled).toBe(true);
    expect(buttonByLabel("Move Charlie down")!.disabled).toBe(false);
    expect(document.activeElement).toBe(buttonByLabel("Move Charlie down"));
    // An unticked deck in between has no move buttons and doesn't cost a step.
    await act(async () => container.querySelectorAll<HTMLInputElement>(".plan-decks-choice-row input")[1]!.click());
    await settle();
    expect(buttonByLabel("Move Alpha up")).toBeUndefined();
    await act(async () => buttonByLabel("Move Bravo up")!.click());
    await settle();
    expect(new URL(urls.at(-1)!, "http://127.0.0.1").searchParams.getAll("deckId")).toEqual([
      bravo.deckId,
      charlie.deckId,
    ]);
    expect(buttonByLabel("Move Bravo up")!.disabled).toBe(true);
  });

  it("lists a partly covered deck under both goes to and missing in", async () => {
    const plan = makePlan([alpha, bravo], {
      shared: {
        cards: [
          card(1, "Split Gem", {
            have: 2,
            need: 4,
            missing: 2,
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 2, gets: 2 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 2, gets: 1 },
            ],
          }),
        ],
        missingCopies: 2,
        cost: null,
        unpricedCards: 1,
      },
    });
    await mountDialog([alpha, bravo], () => json(plan));
    await settle();
    const row = container.querySelector(".plan-decks-row")!;
    expect(row.textContent).toContain("Goes to Alpha ×2; Bravo · Missing in Bravo");
  });

  it("hides the move controls and sends share=1 when sharing copies", async () => {
    const urls: string[] = [];
    const plan = makePlan([alpha, bravo], {
      shared: {
        cards: [
          card(1, "Shared Gem", {
            have: 1,
            need: 3,
            missing: 2,
            unitPrice: "12.00",
            cost: "24.00",
            decks: [
              { deckId: alpha.deckId, title: alpha.title, quantity: 1, gets: 1 },
              { deckId: bravo.deckId, title: bravo.title, quantity: 2, gets: 0 },
            ],
          }),
        ],
        missingCopies: 2,
        cost: "24.00",
        unpricedCards: 0,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return json(plan);
      }),
    );
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo]} onClose={() => {}} />));
    await settle();
    expect(text()).toContain("Copies go to the decks from top to bottom.");
    expect(buttonByLabel("Move Alpha up")).toBeDefined();
    expect(text()).toContain("Goes to Alpha · Missing in Bravo ×2");
    const shareBox = checkbox("Share copies between decks")!;
    expect(shareBox.checked).toBe(false);
    await act(async () => shareBox.click());
    await settle();
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("share=1");
    expect(buttonByLabel("Move Alpha up")).toBeUndefined();
    expect(buttonByLabel("Move Bravo down")).toBeUndefined();
    expect(text()).not.toContain("Copies go to the decks from top to bottom.");
    expect(text()).toContain(
      "You are short of 1 card that more than one deck wants. 2 more copies would cost about $24.00.",
    );
    expect(text()).toContain("Wanted by Alpha; Bravo ×2");
    expect(text()).not.toContain("Goes to");
  });

  it("drops a deleted deck, says so and loads the plan again", async () => {
    const urls: string[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input));
        calls += 1;
        if (calls === 1) return json({ error: "Deck not found", deckId: charlie.deckId }, 404);
        return json(makePlan([alpha, bravo]));
      }),
    );
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo, charlie]} onClose={() => {}} />));
    await settle();
    expect(text()).toContain("Charlie was deleted and is left out.");
    expect(checkbox("Charlie")).toBeUndefined();
    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]!, "http://127.0.0.1").searchParams.getAll("deckId")).toEqual([alpha.deckId, bravo.deckId]);
    expect(text()).toContain("You have enough copies for all of these decks.");
  });

  it("shows Choose at least two decks after a deletion leaves one", async () => {
    const fetchMock = vi.fn(async () => json({ error: "Deck not found", deckId: bravo.deckId }, 404));
    vi.stubGlobal("fetch", fetchMock);
    root = createRoot(container);
    await act(async () => root!.render(<PlanDecksDialog decks={[alpha, bravo]} onClose={() => {}} />));
    await settle();
    expect(text()).toContain("Bravo was deleted and is left out.");
    expect(text()).toContain("Choose at least two decks.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
