// @vitest-environment happy-dom
import { type DeckKitManaResult } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BuildMana } from "./build-mana.js";

const result: DeckKitManaResult = {
  status: "ok",
  pins: {
    kit: { libSha256: "sha256:kit" },
    cardData: { sha256: "sha256:cards" },
    profile: { id: "commander", version: "1", hash: "sha256:profile" },
  },
  ledger: {
    colors: {
      W: {
        landSources: 8,
        lands: [{ name: "Plains", quantity: 8, mv: 0 }],
        fetches: [],
        early: [{ name: "Arcane Signet", quantity: 1, mv: 2 }],
        restricted: [{ name: "Fixture Vault", quantity: 2, mv: 1 }],
      },
    },
    by_cast_turn: {
      W: { 2: { cards: [{ name: "Wrath of God", turn: 4, probability: 0.94 }], checked: 1, on_time: 1 } },
    },
    target: 0.9,
    model: "on the play, no mulligan",
    identityKnown: true,
    inputNames: { Plains: "Fixture Plains Alias" },
    unknownNames: [],
    conditionalSources: ["Fixture Filter"],
    unclassifiedSources: [],
    unclassifiedDemand: ["Fixture Spell Land"],
  },
};
const target = { deckId: "deck-a", versionId: "version-a" };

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
  vi.unstubAllGlobals();
});

async function toggleMana() {
  await act(async () => container.querySelector("button")?.click());
}

it("loads on mount, keeps the headline in the toggle, and shows totals and coverage with no source lists", async () => {
  const fetch = vi.fn(async () => Response.json(result));
  vi.stubGlobal("fetch", fetch);
  await act(async () => root.render(<BuildMana {...target} />));
  const toggle = container.querySelector("button");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(toggle?.textContent).toContain("coverage on target");
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/mana?versionId=version-a", expect.anything());
  const body = container.querySelector<HTMLElement>(`[id="${toggle?.getAttribute("aria-controls")}"]`);
  expect(body?.hasAttribute("hidden")).toBe(true);
  await toggleMana();
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(body?.textContent).toContain("Coverage target: 90% on time.");
  expect(body?.textContent).toContain("White 9 sources · 1 of 1 on time");
  const chart = body?.querySelector(".deck-stats-bars");
  expect(chart?.getAttribute("role")).toBe("img");
  expect(chart?.getAttribute("aria-label")).toBe("Mana coverage: White 9 sources · 1 of 1 on time");
  expect(body?.querySelectorAll(".deck-stats-bar")).toHaveLength(1);
  expect(body?.querySelector<HTMLElement>(".deck-stats-bar-fill")?.style.width).toBe("100%");
  for (const gone of [
    "Assumptions",
    "on the play",
    "Conditional mana",
    "Unmodeled",
    "Restricted",
    "Later sources",
    "Fixture Filter",
    "Fixture Spell Land",
  ]) {
    expect(body?.textContent).not.toContain(gone);
  }
  expect(body?.querySelector("button")).toBeNull();
  for (const source of ["Plains", "Arcane Signet", "Fixture Vault", "Wrath of God"]) {
    expect(body?.textContent).not.toContain(source);
  }
});

it.each([
  [{ status: "missing-card-cache" }, "Mana could not be loaded."],
  [{ status: "unsupported-profile", profileId: "no-format" }, "Mana is available for Commander decks only."],
  [
    { status: "ambiguous-card", cards: [{ name: "Twin Card", matches: ["Twin Card", "twin card"] }] },
    "Mana could not be loaded.",
  ],
])("shows a visible status for %j", async (response, message) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(response)),
  );
  await act(async () => root.render(<BuildMana {...target} />));
  await toggleMana();
  expect(container.querySelector('[role="status"]')?.textContent).toContain(message);
});

it("shows one plain failure line when the kit data is missing, with no console error", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ status: "missing-card-cache" })),
  );
  await act(async () => root.render(<BuildMana {...target} />));
  await toggleMana();
  const statuses = container.querySelectorAll('[role="status"]');
  expect(statuses).toHaveLength(1);
  expect(statuses[0]?.textContent).toBe("Mana could not be loaded.");
  expect(container.textContent).not.toMatch(/unknown|unset|provisional|ambiguous|assumption|not computed/i);
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
});

it("omits the collapsed verdict and per-color coverage when an active card is missing", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...result, ledger: { ...result.ledger, unknownNames: ["Fixture Missing"] } })),
  );
  await act(async () => root.render(<BuildMana {...target} />));
  const toggle = container.querySelector("button");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(toggle?.textContent).toBe("Mana");
  await toggleMana();
  expect(container.textContent).toContain("White: 9 sources");
  expect(container.querySelector(".deck-stats-bars")).toBeNull();
  expect(container.textContent).not.toMatch(/unknown|Fixture Missing/);
  expect(container.textContent).not.toContain("1 of 1 on time");
});

it("scales the mana bars to this chart's largest colour, not a shared axis", async () => {
  const twoColors: DeckKitManaResult = {
    ...result,
    ledger: {
      ...result.ledger,
      colors: {
        W: { landSources: 8, lands: [], fetches: [], early: [], restricted: [] },
        G: { landSources: 2, lands: [], fetches: [], early: [], restricted: [] },
      },
      by_cast_turn: { W: { 1: { cards: [], checked: 1, on_time: 1 } } },
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(twoColors)),
  );
  await act(async () => root.render(<BuildMana {...target} />));
  await toggleMana();
  expect(container.querySelector(".deck-stats-bars")?.getAttribute("aria-label")).toBe(
    "Mana coverage: White 8 sources · 1 of 1 on time; Green 2 sources",
  );
  const widths = [...container.querySelectorAll<HTMLElement>(".deck-stats-bar-fill")].map((bar) => bar.style.width);
  expect(widths).toEqual(["100%", "25%"]);
});

it("shows one plain line when the deck has no colored mana", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...result, ledger: { ...result.ledger, colors: {}, identityKnown: false } })),
  );
  await act(async () => root.render(<BuildMana {...target} />));
  await toggleMana();
  expect(container.querySelector("p")?.textContent).toBe("No colored mana to show.");
  expect(container.textContent).not.toContain("nknown");
});

it("aborts a stale request and shows loading for the new revision", async () => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetch);
  await act(async () => root.render(<BuildMana {...target} />));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading mana…");
  const oldSignal = fetch.mock.calls[0]?.[1].signal;
  expect(oldSignal?.aborted).toBe(false);
  await act(async () => root.render(<BuildMana {...target} versionId="version-b" />));
  expect(oldSignal?.aborted).toBe(true);
  expect(fetch).toHaveBeenLastCalledWith("/api/decks/deck-a/mana?versionId=version-b", expect.anything());
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading mana…");
  await toggleMana();
  expect(container.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
});
