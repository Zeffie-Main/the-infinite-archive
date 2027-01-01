// @vitest-environment happy-dom
import {
  type DeckEntry,
  type DeckKitBracketResult,
  type DeckKitManaResult,
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeckWorkspace } from "../use-deck-workspace.js";
import { showBracketAnalysis } from "./build-bracket.js";
import { BuildStatsSection, creatureLean, curveMedian } from "./build-stats-section.js";
import { activeSection, BuildTabs, CARDS_SECTION_ID, STATS_SECTION_ID } from "./build-tabs.js";

const deckId = deckIdSchema.parse("10000000-0000-4000-8000-000000000001");
const versionId = deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000002");
const entry = (n: number, name: string, quantity = 1): DeckEntry => ({
  entryId: deckEntryIdSchema.parse(`20000000-0000-4000-8000-00000000000${n}`),
  name,
  board: "mainboard",
  quantity,
  identity: { state: "unknown", unresolvedId: name as never, reason: "not-provided" },
  printing: { state: "unlocked" },
});
const known = (value: unknown) => ({ state: "known", value });
const fact = (entryId: string, type: string, manaValue: number, colors: string[]) => ({
  entryId,
  type: known(type),
  manaValue: known(manaValue),
  colors: known(colors),
});

const entries = [entry(1, "Elf A", 2), entry(2, "Elf B"), entry(3, "Forest", 3), entry(4, "Missing Card")];
const [elfA, elfB, forest, missing] = entries as [DeckEntry, DeckEntry, DeckEntry, DeckEntry];
const completeFacts = new Map([
  [elfA.entryId, fact(elfA.entryId, "Creature — Elf Warrior", 2, ["G"])],
  [elfB.entryId, fact(elfB.entryId, "Creature — Elf Druid", 4, ["G"])],
  [forest.entryId, fact(forest.entryId, "Basic Land — Forest", 0, [])],
]);

const bracket = {
  status: "ok",
  pins: {
    kit: { libSha256: "sha256:kit" },
    cardData: { sha256: "sha256:cards" },
    profile: { id: "commander", version: "1", hash: "sha256:profile" },
  },
  bracket: {
    low: 2,
    high: 2,
    text: "2",
    verdict: { status: "known", unchecked: [] },
    basis: "static rule checks",
    unknowns: [],
    warpReasons: [],
    levels: [
      {
        number: 2,
        status: "confirmed",
        rules: [{ id: "game_changers", label: "Game Changers", status: "clear", detail: "none found" }],
      },
    ],
    gameChangers: [],
    countCards: { tutors: ["Elf A"], fastMana: ["Elf B"] },
    sources: [],
    firm: { bracket: 2, confidence: "high", reasons: [], unchecked: [] },
    winTurn: {
      model: "win-turn-v1",
      calibrated: false,
      turn: 8,
      early: 6,
      late: 10,
      confidence: "high",
      missing: [],
      components: [
        { signal: "tutors", turns: -0.4, detail: "2 tutor(s)" },
        { signal: "fast mana", turns: -0.75, detail: "1 non-land ramp card(s) with MV 1 or less" },
      ],
    },
  },
} as unknown as DeckKitBracketResult;
const mana = {
  status: "ok",
  ledger: {
    colors: { G: { landSources: 8, lands: [], fetches: [], early: [], restricted: [] } },
    by_cast_turn: { G: { 1: { cards: [], checked: 2, on_time: 2 } } },
    target: 0.9,
    unknownNames: [],
    unclassifiedSources: [],
  },
} as unknown as DeckKitManaResult;

function workspaceFor(list: DeckEntry[], facts: Map<string, unknown>, price?: unknown, saveState = "idle") {
  return {
    displayedDocument: { deckId, version: { versionId, entries: list } },
    savedDocument: { deckId, version: { versionId, revision: 3, entries: list, preferences: {} } },
    writeToken: "token",
    saveState,
    factsByEntry: facts,
    statsFactsStatus: "current",
    catalogFacts: price ? { versionId, priceSummary: price } : null,
  } as unknown as DeckWorkspace;
}
const control = { focus: undefined, onFocus: () => {} };

let container: HTMLElement;
let root: Root;
const scrolled: string[] = [];
let observers: { callback: IntersectionObserverCallback; options?: IntersectionObserverInit }[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/mana") ? Response.json(mana) : Response.json(bracket),
    ),
  );
  scrolled.length = 0;
  observers = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push({ callback, options });
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll(".build-workspace").forEach((host) => host.remove());
  vi.unstubAllGlobals();
});

async function render(workspace: DeckWorkspace) {
  await act(async () => root.render(<BuildStatsSection workspace={workspace} control={control} />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}
const headings = () => [...container.querySelectorAll("h2")].map((heading) => heading.textContent);
const box = (title: string) =>
  [...container.querySelectorAll(".build-stats-panel")].find(
    (panel) => panel.querySelector("h2")?.textContent === title,
  );
const subtitles = (panel: Element | undefined) =>
  [...(panel?.querySelectorAll(".build-stats-subtitle") ?? [])].map((line) => line.textContent);

it("shows the empty state, not zeros, for a deck with no cards", async () => {
  await render(workspaceFor([], new Map()));
  expect(container.querySelector(".build-stats-empty")?.textContent).toMatch(/No cards yet/);
  expect(headings()).toEqual(["Stats"]);
  expect(container.textContent).not.toMatch(/\b0\b/);
});

it("lists the panels in the decided order, with the sidebar's numbers", async () => {
  await render(
    workspaceFor([elfA, elfB, forest], completeFacts, {
      state: "complete",
      amount: "12.50",
      currency: "USD",
      pricedQuantity: 6,
      totalQuantity: 6,
    }),
  );
  expect(headings()).toEqual([
    "Stats",
    "Bracket",
    "What sets the bracket",
    "Mana",
    "Summary",
    "Mana curve",
    "Colors",
    "Types",
    "Creature lean",
    "Price",
  ]);
  expect(container.textContent).toContain("6 cards · 2.67 average mana value · 3 lands · 3 spells");
  expect(container.textContent).toContain("Median mana value 2");
  expect(container.textContent).toContain("Elf 100%");
  expect(container.textContent).toContain("$12.50");

  const leanChart = box("Creature lean")?.querySelector(".deck-stats-bars");
  expect(leanChart?.getAttribute("aria-label")).toBe("Creature lean: Elf 100%; Warrior 67%; Druid 33%");
  expect(
    [...(leanChart?.querySelectorAll<HTMLElement>(".deck-stats-bar-fill") ?? [])].map((bar) => bar.style.width),
  ).toEqual(["100%", "67%", "33%"]);
  expect(box("Mana")?.querySelector(".deck-stats-bars")?.getAttribute("aria-label")).toBe(
    "Mana coverage: Green 8 sources · 2 of 2 on time",
  );
  const counts = box("What sets the bracket");
  expect([...(counts?.querySelectorAll(".build-bracket-count-line") ?? [])].map((line) => line.textContent)).toEqual([
    "Game Changers - 0",
    "Tutors - 2",
    "Fast mana - 1",
  ]);
  expect(counts?.querySelector(".deck-stats-bars")).toBeNull();
  expect(counts?.querySelector('[data-count="Tutors"] .build-bracket-count-names')?.textContent).toBe("Elf A");
  expect(counts?.querySelector('[data-count="Fast mana"] .build-bracket-count-names')?.textContent).toBe("Elf B");
});

it("gives the listed boxes one shared subtitle, and the chart boxes none", async () => {
  await render(
    workspaceFor([elfA, elfB, forest], completeFacts, {
      state: "complete",
      amount: "12.50",
      currency: "USD",
      pricedQuantity: 6,
      totalQuantity: 6,
    }),
  );
  for (const [title, subtitle] of [
    ["Bracket", "The bracket your cards put you in."],
    ["What sets the bracket", "The cards and rules behind it."],
    ["Mana", "Whether your colors arrive on time."],
    ["Creature lean", "The creature types you run most."],
    ["Price", "What the cards cost today."],
  ] as const) {
    expect(subtitles(box(title)), title).toEqual([subtitle]);
  }
  for (const title of ["Summary", "Mana curve", "Colors", "Types"]) {
    expect(subtitles(box(title)), title).toEqual([]);
  }
});

it("hides facts-dependent values and Price when cards or prices are not firm", async () => {
  const partial = {
    state: "partial",
    amount: "5.00",
    currency: "USD",
    pricedQuantity: 1,
    totalQuantity: 4,
    unpriced: [{ entryId: "10000000-0000-4000-8000-000000000099", name: "Fixture Missing", quantity: 3 }],
  };
  await render(workspaceFor([elfA, elfB, forest, missing], completeFacts, partial));
  expect(headings()).not.toContain("Price");
  expect(headings()).not.toContain("Creature lean");
  expect(container.textContent).toContain("7 cards");
  expect(container.textContent).not.toMatch(/average mana value|lands?\b.*spells|Median/);
});

it("shows no Mana box or chart while the mana ledger is incomplete", async () => {
  const okMana = mana as Extract<DeckKitManaResult, { status: "ok" }>;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/mana")
        ? Response.json({ ...okMana, ledger: { ...okMana.ledger, unknownNames: ["Fixture Missing"] } })
        : Response.json(bracket),
    ),
  );
  await render(workspaceFor([elfA, elfB, forest], completeFacts));
  expect(headings()).not.toContain("Mana");
  expect(container.querySelector('.deck-stats-bars[aria-label^="Mana coverage"]')).toBeNull();
});

it("hides the fact panels while no card has facts", async () => {
  await render(workspaceFor([elfA, missing], new Map()));
  expect(headings()).toEqual(["Stats", "Bracket", "What sets the bracket", "Mana"]);
});

it("sends the popover link to the Bracket panel heading", async () => {
  await render(workspaceFor([elfA, elfB, forest], completeFacts));
  await act(async () => showBracketAnalysis());
  expect(scrolled).toContain("build-stats-bracket");
  expect(document.activeElement?.id).toBe("build-stats-bracket-title");
});

it("curveMedian: middle value, the pair average, and nothing in the open-ended bucket", () => {
  expect(curveMedian([0, 3, 0, 0, 0, 0, 0, 0])).toBe(1);
  expect(curveMedian([0, 1, 1, 0, 0, 0, 0, 0])).toBe(1.5);
  expect(curveMedian([0, 0, 0, 0, 0, 0, 0, 3])).toBeUndefined();
  expect(curveMedian([0, 0, 0, 0, 0, 0, 0, 0])).toBeUndefined();
});

it("creatureLean counts each subtype once per creature, by quantity", () => {
  expect(creatureLean([elfA, elfB, forest], completeFacts as never)).toEqual([
    { name: "Elf", percent: 100 },
    { name: "Warrior", percent: 67 },
    { name: "Druid", percent: 33 },
  ]);
});

it("activeSection flips to Stats at the tab row, or at the page bottom", () => {
  expect(activeSection(900, 44, false)).toBe("cards");
  expect(activeSection(50, 44, false)).toBe("stats");
  expect(activeSection(900, 44, true)).toBe("stats");
});

async function renderTabs(deckName?: string) {
  await act(async () =>
    root.render(
      <>
        <BuildTabs deckName={deckName} />
        <div className="deck-page-title" />
        <div id={CARDS_SECTION_ID} tabIndex={-1} />
        {/* happy-dom lays nothing out; put the Stats section far below the tab row. */}
        <div
          id={STATS_SECTION_ID}
          tabIndex={-1}
          ref={(node) => {
            if (node) node.getBoundingClientRect = () => ({ top: 900, bottom: 1000 }) as DOMRect;
          }}
        />
      </>,
    ),
  );
}
const tab = (name: string) => container.querySelector<HTMLElement>(`[data-tab="${name}"]`)!;

it("a tab click scrolls to its section, focuses it and selects the tab", async () => {
  await renderTabs();
  expect(tab("cards").getAttribute("aria-selected")).toBe("true");
  await act(async () => tab("stats").click());
  expect(scrolled).toEqual([STATS_SECTION_ID]);
  expect(document.activeElement?.id).toBe(STATS_SECTION_ID);
  expect(tab("stats").getAttribute("aria-selected")).toBe("true");
  expect(tab("stats").tabIndex).toBe(0);
  expect(tab("cards").tabIndex).toBe(-1);
});

it("fades the deck name in on the Cards/Stats bar only once the page title is out of view", async () => {
  const deckName = "A very long deck name that must ellipsize in the toggle bar";
  const label = () => container.querySelector(".build-tabs-deck-name");
  await renderTabs(deckName);
  expect(label()).not.toBeNull();
  const bar = container.querySelector(".build-tabs");
  const tabs = container.querySelector(".build-tabs-list");
  expect(bar?.firstElementChild).toBe(tabs);
  expect(tabs!.compareDocumentPosition(label()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(label()?.classList.contains("is-visible")).toBe(false);
  expect(label()?.getAttribute("aria-hidden")).toBe("true");
  const observer = observers.at(-1)!;
  expect(observer.options?.rootMargin).toMatch(/^-\d+(?:\.\d+)?px 0px 0px 0px$/);
  await act(async () =>
    observer.callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver),
  );
  expect(label()?.textContent).toBe(deckName);
  expect(label()?.getAttribute("title")).toBe(deckName);
  expect(label()?.classList.contains("is-visible")).toBe(true);
  expect(label()?.getAttribute("aria-hidden")).toBe("false");
  await act(async () =>
    observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
  );
  expect(label()?.classList.contains("is-visible")).toBe(false);
  expect(label()?.getAttribute("aria-hidden")).toBe("true");
  await renderTabs();
  expect(label()).toBeNull();
});

it("arrow keys move focus between tabs without activating them", async () => {
  await renderTabs();
  tab("cards").focus();
  await act(async () => {
    tab("cards").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(document.activeElement).toBe(tab("stats"));
  expect(tab("cards").getAttribute("aria-selected")).toBe("true");
  expect(scrolled).toEqual([]);
  await act(async () => {
    tab("stats").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(document.activeElement).toBe(tab("cards"));
});

it("defers saved panel requests until idle and reads the latest saved version", async () => {
  let idle: IdleRequestCallback | undefined;
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    idle = callback;
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  const first = workspaceFor([elfA], completeFacts);
  const next = workspaceFor([elfA], completeFacts);
  const nextVersion = deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000003");
  next.savedDocument = { ...next.savedDocument!, version: { ...next.savedDocument!.version, versionId: nextVersion } };
  await act(async () => root.render(<BuildStatsSection workspace={first} control={control} />));
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => root.render(<BuildStatsSection workspace={next} control={control} />));
  await act(async () => {
    idle?.({ didTimeout: false, timeRemaining: () => 50 });
  });
  await act(async () => {});
  const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  expect(urls).toHaveLength(4);
  expect(urls.filter((url) => url.includes(nextVersion))).toHaveLength(3);
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => String(init?.body).includes(nextVersion))).toBe(true);
});

function pendingBuildPicture() {
  const host = document.createElement("div");
  host.className = "build-workspace";
  const image = document.createElement("img");
  Object.defineProperty(image, "complete", { value: false, configurable: true });
  image.getBoundingClientRect = () => ({ width: 120, top: 10, bottom: 190 }) as DOMRect;
  host.append(image);
  document.body.append(host);
  return { host, image };
}

it("waits for visible Build pictures before sending panel requests", async () => {
  let idle: IdleRequestCallback | undefined;
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    idle = callback;
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  const { image } = pendingBuildPicture();
  await act(async () =>
    root.render(<BuildStatsSection workspace={workspaceFor([elfA], completeFacts)} control={control} />),
  );
  await act(async () => {
    idle?.({ didTimeout: false, timeRemaining: () => 50 });
  });
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    image.dispatchEvent(new Event("load"));
  });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("makes no request or state update when unmounted while waiting for a picture", async () => {
  let idle: IdleRequestCallback | undefined;
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    idle = callback;
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  const { image } = pendingBuildPicture();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await act(async () =>
    root.render(<BuildStatsSection workspace={workspaceFor([elfA], completeFacts)} control={control} />),
  );
  await act(async () => {
    idle?.({ didTimeout: false, timeRemaining: () => 50 });
  });
  await act(async () => root.unmount());
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    image.dispatchEvent(new Event("load"));
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});

const completePrice = {
  state: "complete",
  amount: 6.86,
  currency: "USD",
  pricedQuantity: 1,
  totalQuantity: 1,
  unpriced: [],
};

it("suppresses saved-revision panels and price while the draft is unsaved, then restores them (#1674)", async () => {
  const text = () => container.textContent ?? "";
  const render = (saveState: string) =>
    act(async () =>
      root.render(
        <BuildStatsSection
          workspace={workspaceFor([elfA], completeFacts, completePrice, saveState)}
          control={control}
        />,
      ),
    );
  await render("idle");
  await act(async () => {});
  expect(text()).toContain("Mana");
  expect(text()).toContain("$6.86");
  // A changed draft shares the saved versionId: nothing saved may show, and the scope names the revision.
  await render("unsaved");
  expect(text()).not.toContain("$6.86");
  expect(container.querySelector(".build-mana")).toBeNull();
  expect(text()).toContain("Saved revision 3");
  expect(text()).toContain("Summary");
  // Undo back to the saved list: panels remount and read the saved revision again.
  const calls = vi.mocked(fetch).mock.calls.length;
  await render("idle");
  await act(async () => {});
  expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(calls);
  expect(text()).toContain("$6.86");
  expect(text()).not.toContain("Saved revision 3");
});

it("ignores a response that lands after the draft became unsaved (#1674)", async () => {
  let release: (() => void) | undefined;
  vi.mocked(fetch).mockImplementation(
    (input) =>
      new Promise((resolve) => {
        release = () => resolve(Response.json(String(input).includes("/mana") ? mana : bracket));
      }),
  );
  const render = (saveState: string) =>
    act(async () =>
      root.render(
        <BuildStatsSection workspace={workspaceFor([elfA], completeFacts, undefined, saveState)} control={control} />,
      ),
    );
  await render("idle");
  await act(async () => {});
  await render("unsaved");
  await act(async () => release?.());
  expect(container.querySelector(".build-mana")).toBeNull();
});
