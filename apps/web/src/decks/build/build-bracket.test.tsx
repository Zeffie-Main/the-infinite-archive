// @vitest-environment happy-dom
import {
  type DeckEntry,
  type DeckKitBracketResult,
  type DeckKitWinTurn,
  deckEntryIdSchema,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeSpellbookRefreshPreference } from "../../spellbook-refresh-preference.js";
import {
  BracketStatsPanels,
  bracketBreakdown,
  bracketLabel,
  bracketNumber,
  useBracketResult,
} from "./build-bracket.js";

const entry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  name: "Fierce Guardianship",
  quantity: 1,
  board: "mainboard",
  identity: {
    state: "unknown",
    unresolvedId: unresolvedDeckIdentityIdSchema.parse("20000000-0000-4000-8000-000000000001"),
    reason: "not-provided",
  },
  printing: { state: "unlocked" },
};
const winTurn: DeckKitWinTurn = {
  model: "win-turn-v1",
  calibrated: false,
  turn: 8,
  early: 6,
  late: 10,
  confidence: "medium",
  missing: [],
  components: [
    { signal: "curve", turns: -1, detail: "nonland average MV 2.00" },
    { signal: "tutors", turns: -0.4, detail: "2 tutor(s)" },
    { signal: "extra turns", turns: -0.3, detail: "1 extra-turn card(s)" },
  ],
};
const result: DeckKitBracketResult = {
  status: "ok",
  pins: {
    kit: { libSha256: "sha256:kit" },
    cardData: { sha256: "sha256:cards" },
    profile: { id: "commander", version: "1", hash: "sha256:profile" },
  },
  bracket: {
    low: 1,
    high: 4,
    text: "1–4",
    verdict: { status: "unknown", unchecked: ["two-card combos"] },
    basis: "static rule checks only; intent, play pattern and table expectations not assessed",
    unknowns: ["intent, table experience and cEDH metagame fit not assessed"],
    warpReasons: ["Game Changers 1 → 3"],
    levels: [
      {
        number: 1,
        status: "flagged",
        rules: [
          { id: "game_changers", label: "Game Changers ≤ 0", status: "flagged", detail: "1 known, cap 0" },
          {
            id: "mass_land_denial",
            label: "mass land denial outside default expectation",
            status: "clear",
            detail: "none found; coverage complete",
          },
          { id: "extra_turns", label: "no extra turns by default", status: "clear", detail: "0 tagged copy/copies" },
          {
            id: "two_card_combos",
            label: "two-card combos",
            status: "clear",
            detail: "no relevant cheap or two-card combo found",
          },
        ],
      },
      {
        number: 2,
        status: "possible",
        rules: [
          { id: "game_changers", label: "Game Changers ≤ 0", status: "flagged", detail: "1 known, cap 0" },
          {
            id: "two_card_combos",
            label: "two-card combos",
            status: "clear",
            detail: "no relevant cheap or two-card combo found",
          },
        ],
      },
      {
        number: 3,
        status: "possible",
        rules: [{ id: "game_changers", label: "Game Changers ≤ 3", status: "within_cap", detail: "1 within cap" }],
      },
    ],
    gameChangers: [{ name: "Fierce Guardianship", quantity: 1 }],
    extraTurnCount: 1,
    twoCardComboCount: 0,
    countCards: {
      tutors: ["Demonic Consultation"],
      fastMana: ["Sol Ring"],
      extraTurns: ["Time Warp"],
    },
    sources: [
      { name: "Scryfall Tagger oracle_tags", date: null },
      { name: "Commander Spellbook estimate-bracket", date: "2026-12-03" },
    ],
    firm: {
      bracket: 3,
      confidence: "medium",
      reasons: ["Game Changers ≤ 0: 1 known, cap 0"],
      unchecked: ["two-card combos"],
    },
    rulesVersion: "wotc-brackets-2026-02-09",
    winTurn,
  },
};
const props = { deckId: "deck-a", versionId: "version-a", entries: [entry], writeToken: "token" };
// Firm bracket 4 with one Game Changer over the Bracket 3 cap.
const flagged: Extract<DeckKitBracketResult, { status: "ok" }> = {
  ...(result as Extract<DeckKitBracketResult, { status: "ok" }>),
  bracket: {
    ...result.bracket,
    low: 4,
    high: 4,
    verdict: { status: "known", unchecked: [] },
    unknowns: [],
    levels: [
      {
        number: 3,
        status: "flagged",
        rules: [
          { id: "game_changers", label: "Game Changers ≤ 3", status: "flagged", detail: "4 known, cap 3" },
          { id: "extra_turns", label: "extra turns", status: "clear", detail: "0 tagged" },
        ],
      },
    ],
    firm: { bracket: 4, confidence: "high", reasons: ["Game Changers ≤ 3: 4 known, cap 3"], unchecked: [] },
    winTurn: { ...winTurn, turn: 6, components: [] },
  },
};
const withoutWinTurn: Extract<DeckKitBracketResult, { status: "ok" }> = {
  ...(result as Extract<DeckKitBracketResult, { status: "ok" }>),
  bracket: { ...result.bracket, winTurn: undefined },
};

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

/** Reads the bracket the way the Stats section does and shows its panels. */
function BracketHost({
  deckId,
  versionId,
  writeToken,
  storedBracket,
}: typeof props & { storedBracket?: Parameters<typeof useBracketResult>[4] }) {
  return (
    <BracketStatsPanels
      result={useBracketResult(deckId, versionId, writeToken, true, storedBracket)}
      entries={props.entries}
    />
  );
}

async function render(value: DeckKitBracketResult) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(value)),
  );
  await act(async () => root.render(<BracketHost {...props} />));
}

it("maps the firm bracket to its number and label, and to nothing when the kit has no bracket", () => {
  expect(bracketNumber(result)).toBe(3);
  expect(bracketLabel(result)).toBe("Bracket 3");
  expect(bracketNumber(flagged)).toBe(4);
  expect(bracketNumber({ status: "missing-card-cache" })).toBeUndefined();
  expect(bracketNumber("error")).toBeUndefined();
  expect(bracketNumber(undefined)).toBeUndefined();
  expect(bracketLabel(undefined)).toBe("");
});

it("shows the mass land denial row only when the kit gives a firm count", () => {
  expect(bracketBreakdown(result).map(([label, count]) => `${label} ${count}`)).toEqual([
    "Game Changers 1",
    "Tutors 2",
    "Fast mana 0",
    "Combos 0",
    "Extra turns 1",
  ]);
  const base = result as Extract<DeckKitBracketResult, { status: "ok" }>;
  expect(bracketBreakdown(result)[1]?.[2]).toEqual(["Demonic Consultation"]);
  const withLandDenial: Extract<DeckKitBracketResult, { status: "ok" }> = {
    ...base,
    bracket: { ...base.bracket, massLandDenialCount: 2 },
  };
  expect(bracketBreakdown(withLandDenial).find(([label]) => label === "Mass land denial")?.[1]).toBe(2);
  expect(bracketBreakdown(undefined)).toEqual([]);
  expect(bracketBreakdown({ status: "missing-card-cache" })).toEqual([]);
});

it("shows combo and extra-turn counts only from the firm bracket fields", async () => {
  const withoutCounts = {
    ...result,
    bracket: { ...result.bracket, extraTurnCount: undefined, twoCardComboCount: undefined },
  };
  expect(bracketBreakdown(withoutCounts).map(([label]) => label)).not.toContain("Extra turns");
  expect(bracketBreakdown(withoutCounts).map(([label]) => label)).not.toContain("Combos");
  expect(
    bracketBreakdown({ ...withoutCounts, bracket: { ...withoutCounts.bracket, twoCardComboCount: 0 } }).find(
      ([label]) => label === "Combos",
    )?.[1],
  ).toBe(0);
  await render({ ...withoutCounts, bracket: { ...withoutCounts.bracket, twoCardComboCount: 2 } });
  expect(container.textContent).toContain("Combos - 2");
});

it("explains the bracket and names what each combo does, and a card name leads to its row", async () => {
  const combos = [
    { cards: ["Fierce Guardianship", "Time Warp"], result: "endless mana" },
    { cards: ["Sol Ring", "Time Warp"], needsMore: true as const },
  ];
  const why = ["It plays a Game Changer. Brackets 1 and 2 allow none, bracket 3 allows up to three."];
  await act(async () =>
    root.render(
      <>
        <BracketStatsPanels result={{ ...result, bracket: { ...result.bracket, why, combos } }} entries={[entry]} />
        <div data-entry-id={entry.entryId} tabIndex={-1} />
      </>,
    ),
  );
  const panel = container.querySelector("#build-stats-bracket");
  expect(panel?.textContent).toContain("This deck: turn 8");
  expect(panel?.querySelector("h3")?.textContent).toBe("Why Bracket 3");
  expect([...(panel?.querySelectorAll("li") ?? [])].map((item) => item.textContent)).toEqual(why);
  const row = container.querySelector('[data-count="Combos"]');
  expect(row?.querySelector("summary")?.textContent).toBe("Combos - 2");
  expect([...(row?.querySelectorAll("li") ?? [])].map((item) => item.textContent)).toEqual([
    "Fierce Guardianship + Time Warp: endless mana",
    "Sol Ring + Time Warp (needs one more card)",
  ]);

  const entryRow = container.querySelector<HTMLElement>("[data-entry-id]");
  const scroll = vi.fn();
  if (entryRow) entryRow.scrollIntoView = scroll;
  row?.querySelector("button")?.click();
  expect(document.activeElement).toBe(entryRow);
  expect(scroll).toHaveBeenCalledWith({ block: "center" });
});

it("never shows the kit's own rule text when it gave no plain sentence", async () => {
  await render(flagged);
  expect(container.querySelector(".build-bracket-badge")?.textContent).toBe("Bracket 4");
  expect(container.querySelector("h3")).toBeNull();
  expect(container.textContent).not.toMatch(/known, cap|≤|provisional|unset|target/i);
});

it("omits the win-turn estimates and keeps firm bracket counts when the kit has no win turn", async () => {
  await render(withoutWinTurn);
  expect(container.textContent).toContain("Bracket 3");
  expect(container.textContent).toContain("Game Changers - 1");
  expect(container.textContent).not.toContain("This deck: turn");
  expect(container.textContent).not.toContain("Tutors ");
  expect(container.textContent).toContain("Extra turns - 1");
});

it("shows one plain failure line for a missing cache, with no console error", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  await render({ status: "missing-card-cache" });
  const statuses = container.querySelectorAll('[role="status"]');
  expect(statuses).toHaveLength(1);
  expect(statuses[0]?.textContent).toBe("Bracket could not be loaded.");
  expect(container.textContent).not.toMatch(/unknown|unset|provisional|ambiguous|assumption|not computed/i);
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
});

it("shows a visible status for an unsupported profile", async () => {
  await render({ status: "unsupported-profile", profileId: "no-format" });
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    "Bracket is available for Commander decks only.",
  );
});

it("shows no bracket when the estimate fails", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline"))),
  );
  await act(async () => root.render(<BracketHost {...props} />));
  expect(container.querySelector(".build-bracket-badge")).toBeNull();
  expect(container.textContent).not.toMatch(/target|unset|unknown|not computed/i);
});

it("renders the Stats panels from firm facts only", async () => {
  await act(async () => root.render(<BracketStatsPanels result={result} entries={[entry]} />));
  const headings = [...container.querySelectorAll("h2")].map((heading) => heading.textContent);
  expect(headings).toEqual(["Bracket", "What sets the bracket"]);
  expect([...container.querySelectorAll(".build-stats-subtitle")].map((line) => line.textContent)).toEqual([
    "The bracket your cards put you in.",
    "The cards and rules behind it.",
  ]);
  expect(container.querySelector("#build-stats-bracket .build-bracket-badge")?.textContent).toBe("Bracket 3");
  expect(container.querySelector("#build-stats-bracket .build-bracket-badge")?.getAttribute("data-bracket")).toBe("3");
  expect(container.querySelector(".build-bracket-range")).not.toBeNull();
  const counts = container.querySelectorAll(".build-bracket-count-line");
  expect([...counts].map((line) => line.textContent)).toEqual([
    "Game Changers - 1",
    "Tutors - 2",
    "Fast mana - 0",
    "Combos - 0",
    "Extra turns - 1",
  ]);
  expect(container.querySelector(".deck-stats-bars")).toBeNull();
  const namesOf = (label: string) =>
    [...container.querySelectorAll(`[data-count="${label}"] .build-bracket-count-names li`)].map(
      (item) => item.textContent,
    );
  expect(container.querySelector(".build-bracket-count-names")?.tagName).toBe("UL");
  expect(namesOf("Game Changers")).toEqual(["Fierce Guardianship"]);
  expect(namesOf("Tutors")).toEqual(["Demonic Consultation"]);
  expect(namesOf("Fast mana")).toEqual(["Sol Ring"]);
  expect(namesOf("Extra turns")).toEqual(["Time Warp"]);
  const gameChangers = container.querySelector('[data-count="Game Changers"]');
  expect(gameChangers?.querySelector("details")?.open).toBe(false);
  expect(gameChangers?.querySelector("summary")?.textContent).toBe("Game Changers - 1");
  const nameButton = gameChangers?.querySelector(".build-bracket-count-names li button");
  expect(nameButton?.textContent).toBe("Fierce Guardianship");
  expect(nameButton?.classList.contains("build-name-link")).toBe(true);
  expect(nameButton?.classList.contains("secondary-button")).toBe(false);
  // A count the kit cannot name shows the count alone, never a placeholder.
  expect(container.querySelector('[data-count="Combos"] .build-bracket-count-names')).toBeNull();
  expect(container.querySelector('[data-count="Combos"] details')).toBeNull();
  expect(container.textContent).toContain("Fierce Guardianship");
  expect(container.textContent).not.toMatch(/unknown|provisional|unset|confidence|none available/i);
});

it("shows only the Bracket panel's status while the result is missing or failed", async () => {
  await act(async () => root.render(<BracketStatsPanels result="error" entries={[entry]} />));
  expect([...container.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual(["Bracket"]);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Bracket could not be loaded.");
});

it("refreshes the bracket in the background when the Spellbook switch is on", async () => {
  const refreshed = {
    ...result,
    bracket: { ...(result as Extract<DeckKitBracketResult, { status: "ok" }>).bracket, twoCardComboCount: 1 },
  };
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json(String(input).includes("/refresh") ? refreshed : result);
    }),
  );
  await act(async () => root.render(<BracketHost {...props} writeToken="token" />));
  await vi.waitFor(() => expect(calls).toContain("POST /api/decks/deck-a/bracket/refresh"));
  expect(container.textContent).toContain("Combos - 1");
});

it("makes no Spellbook refresh call when the switch is off", async () => {
  writeSpellbookRefreshPreference(false);
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json(result);
    }),
  );
  await act(async () => root.render(<BracketHost {...props} writeToken="token" />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(calls).toEqual(["POST /api/decks/deck-a/bracket/refresh"]);
});

it("shares the saved-version read between consumers and reads a changed version", async () => {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(result));
  vi.stubGlobal("fetch", fetchMock);
  await act(async () =>
    root.render(
      <>
        <BracketHost {...props} />
        <BracketHost {...props} />
      </>,
    ),
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () =>
    root.render(
      <>
        <BracketHost {...props} />
        <BracketHost {...props} versionId="version-b" />
      </>,
    ),
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1]?.[1]?.body).toContain("version-b");
});

it("uses a stored bracket immediately without a request", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  await act(async () =>
    root.render(<BracketHost {...props} storedBracket={{ ...result, bracketAt: "2026-12-13T00:00:00Z" }} />),
  );
  expect(container.textContent).toContain("Bracket 3");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("shows a stale stored bracket while refreshing once", async () => {
  const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  await act(async () =>
    root.render(
      <BracketHost {...props} storedBracket={{ ...result, bracketAt: "2026-12-13T00:00:00Z", identityStale: true }} />,
    ),
  );
  expect(container.textContent).toContain("Bracket 3");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("shows no bracket on failure and retries on reopening", async () => {
  const fetchMock = vi.fn(async () => {
    throw new Error("offline");
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => root.render(<BracketHost {...props} />));
  expect(container.textContent).not.toContain("Bracket 3");
  await act(async () => root.render(null));
  await act(async () => root.render(<BracketHost {...props} />));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
