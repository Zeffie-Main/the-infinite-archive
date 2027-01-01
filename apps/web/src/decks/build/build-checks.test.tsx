// @vitest-environment happy-dom
import {
  deckEntryIdSchema,
  type DeckEntry,
  type DeckKitAnalyzeResult,
  neutralSocialPolicy,
  oracleIdSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BuildChecks } from "./build-checks.js";

const entry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  name: "Example, Missing Card",
  quantity: 1,
  board: "mainboard",
  identity: { state: "known", oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000001") },
  printing: { state: "unlocked" },
};
const result: DeckKitAnalyzeResult = {
  status: "ok",
  pins: {
    kit: { libSha256: "sha256:kit" },
    cardData: { sha256: "sha256:cards" },
    profile: { id: "commander", version: "1", hash: "sha256:profile" },
  },
  analysis: {
    commanders: [],
    colorIdentity: null,
    total: 1,
    unknownCards: 1,
    unknownNames: [entry.name],
    lands: 0,
    spellLands: 0,
    nonlandAverageMv: null,
    nonlandMvCards: 0,
    counts: { commanders: [], nonland: 0, types: {}, rarities: {} },
    tapped: { always: 0, conditional: 0, fetch: 0, probability: null },
    combosKnown: false,
    precon: {
      status: "fail",
      failing: ["Lands"],
      unknown: ["Average MV", `unrecognised cards: ${entry.name}`],
      unreviewed: ["Ramp"],
      metrics: [
        { key: "lands", label: "Lands", value: 0, status: "fail", pass: false },
        { key: "average", label: "Average MV", value: null, status: "unknown", pass: null },
        { key: "ramp", label: "Ramp", value: 0, status: "unreviewed", pass: null },
        { key: "other", label: "Other", value: 1, status: "pass", pass: true },
      ],
    },
  },
};

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
const target = {
  deckId: "deck-a",
  versionId: "version-a",
  entries: [entry],
  policy: neutralSocialPolicy(),
  onSavePolicy: async () => "",
};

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

// Table fit loads beside the checks; these tests only follow the checks request.
const withTableFit =
  (checks: (url: string) => Promise<Response>) =>
  (url: string): Promise<Response> =>
    url.includes("/table-fit") ? Promise.resolve(Response.json({ status: "missing-card-cache" })) : checks(url);

async function toggleChecks() {
  await act(async () => container.querySelector("button")?.click());
}

it("shows the unknown count in the collapsed headline, then renders metric states, findings and provenance", async () => {
  const fetch = vi.fn(withTableFit(async () => Response.json(result)));
  vi.stubGlobal("fetch", fetch);
  await act(async () => root.render(<BuildChecks {...target} />));
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/checks?versionId=version-a", expect.anything());
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/table-fit?versionId=version-a", expect.anything());
  const toggle = container.querySelector("button");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(toggle?.textContent).toContain("2 unknown");
  const controls = toggle?.getAttribute("aria-controls");
  expect(container.querySelector(`[id="${controls}"]`)?.hasAttribute("hidden")).toBe(true);

  await act(async () => {
    root.render(
      <>
        <BuildChecks {...target} />
        <div data-entry-id={entry.entryId} tabIndex={-1} />
      </>,
    );
  });
  await toggleChecks();
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Precon tuning: fail");
  expect(container.textContent).toContain("Lands: 0 · fail");
  expect(container.textContent).toContain("Average MV: Unknown · unknown");
  expect(container.textContent).toContain("Ramp: 0 · unreviewed");
  expect(container.textContent).toContain("Other: 1 · pass");
  expect([...container.querySelectorAll("dt")].slice(0, 3).map((row) => row.textContent)).toEqual([
    "Failing",
    "Unknown",
    "Unreviewed",
  ]);
  const provenance = container.querySelector("details");
  expect(provenance?.open).toBe(false);
  expect(provenance?.textContent).toContain("sha256:kit");
  expect(provenance?.textContent).toContain("sha256:cards");
  expect(provenance?.textContent).toContain("commander · 1");
  const cardButton = [...container.querySelectorAll("button")].find((button) => button.textContent === entry.name);
  expect(cardButton).toBeDefined();
  const row = container.querySelector<HTMLElement>("[data-entry-id]");
  const scroll = vi.fn();
  if (row) row.scrollIntoView = scroll;
  cardButton?.click();
  expect(document.activeElement).toBe(row);
  expect(scroll).toHaveBeenCalledWith({ block: "center" });
});

it("lists data gaps with a count per kind in the developer view", async () => {
  const withGaps = {
    ...result,
    analysis: {
      ...result.analysis,
      gaps: [
        { kind: "unknown-card", name: "Missing One", reason: "card not found in the card data", source: "analysis" },
        { kind: "unknown-card", name: "Missing Two", reason: "card not found in the card data", source: "analysis" },
        {
          kind: "unclassified-mana-source",
          name: "Odd Rock",
          reason: "mana source could not be classified",
          source: "mana-sources",
        },
      ],
    },
  } satisfies DeckKitAnalyzeResult;
  vi.stubGlobal("fetch", vi.fn(withTableFit(async () => Response.json(withGaps))));
  await act(async () => root.render(<BuildChecks {...target} />));
  await toggleChecks();
  expect(container.textContent).toContain("Data gaps");
  expect(container.textContent).toContain("3 gaps across 2 kinds");
  expect(container.textContent).toContain("unknown-card: 2");
  expect(container.textContent).toContain("unclassified-mana-source: 1");
  expect(container.textContent).toContain("Odd Rock · mana source could not be classified (mana-sources)");
});

it.each([
  [{ status: "missing-card-cache" }, "Checks unavailable: deck-kit card data not found."],
  [{ status: "unsupported-profile", profileId: "no-format" }, "Checks are available for Commander decks only."],
])("shows a visible status for %j", async (response, message) => {
  vi.stubGlobal("fetch", vi.fn(withTableFit(async () => Response.json(response))));
  await act(async () => root.render(<BuildChecks {...target} />));
  await toggleChecks();
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(message);
});

it("shows loading and request errors for a new revision", async () => {
  let respond!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      withTableFit(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve;
          }),
      ),
    ),
  );
  await act(async () => root.render(<BuildChecks {...target} />));
  expect(container.textContent).toContain("Loading checks…");
  await act(async () => respond(Response.json(result)));
  expect(container.textContent).toContain("Precon tuning: fail");
  await act(async () => root.render(<BuildChecks {...target} versionId="version-b" />));
  expect(container.textContent).toContain("Loading checks…");
  await act(async () => respond(new Response(null, { status: 503 })));
  expect(container.textContent).toContain("Checks could not be loaded.");
});
