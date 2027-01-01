// @vitest-environment happy-dom
import {
  type DeckEntry,
  type DeckKitTableFit,
  deckEntryIdSchema,
  neutralSocialPolicy,
  oracleIdSchema,
  type SocialPolicy,
  socialPolicySchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BuildTableFit, withDerivedState } from "./build-table-fit.js";

const entry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  name: "Armageddon",
  quantity: 1,
  board: "mainboard",
  identity: { state: "known", oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000001") },
  printing: { state: "unlocked" },
};
const pins = {
  kit: { libSha256: "sha256:kit" },
  cardData: { sha256: "sha256:cards" },
  profile: { id: "commander", version: "1", hash: "sha256:profile" },
};
const row = (area: DeckKitTableFit["areas"][number]["area"], patch = {}): DeckKitTableFit["areas"][number] => ({
  area,
  preference: "neutral",
  count: null,
  cards: null,
  status: "neutral",
  detail: area,
  ...patch,
});
const tableFit = (areas: DeckKitTableFit["areas"], excluded: string[] = []) => ({
  status: "ok",
  pins,
  tableFit: {
    areas,
    excluded,
    flags: [],
    timing: { longTurns: { status: "unknown", rows: [] }, earlyCombo: { status: "unknown", rows: [] } },
  },
});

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

const render = async (policy: SocialPolicy, response: unknown, onSavePolicy = vi.fn(async () => "")) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(response)),
  );
  await act(async () =>
    root.render(
      <>
        <BuildTableFit
          deckId="deck-a"
          versionId="version-a"
          entries={[entry]}
          policy={policy}
          legacy={["no mass land denial please"]}
          onSavePolicy={onSavePolicy}
        />
        <div data-entry-id={entry.entryId} tabIndex={-1} />
      </>,
    ),
  );
  return onSavePolicy;
};

it("derives neutral exactly when every field is neutral and nothing is excluded, and always satisfies the schema", () => {
  const neutral = neutralSocialPolicy();
  expect(withDerivedState({ ...neutral, state: "set" }).state).toBe("neutral");
  for (const patch of [
    { massLandDenial: "avoid" },
    { saltFlags: { stax: "avoid", freeInteraction: "neutral" } },
    { excludedCards: ["Armageddon"] },
  ] as Partial<SocialPolicy>[]) {
    const derived = withDerivedState({ ...neutral, ...patch });
    expect(derived.state).toBe("set");
    expect(socialPolicySchema.safeParse(derived).success).toBe(true);
  }
});

it("reads 'No table preferences set' when neutral, keeps the evidence advisory and shows the earlier note", async () => {
  await render(
    neutralSocialPolicy(),
    tableFit([row("massLandDenial", { count: 1, cards: [{ name: "Armageddon", quantity: 1 }] })]),
  );
  expect(container.textContent).toContain("No table preferences set");
  expect(container.textContent).toContain("Earlier note: “no mass land denial please”");
  expect(container.textContent).toContain("Mass land denial: neutral · No preference");
  expect(container.textContent).toContain("1 detected: Armageddon");
  expect(container.textContent).toContain("Long turns: Unknown");
  expect(container.textContent).toContain("Early combo: Unknown");
  expect(container.textContent).not.toContain("Clear");
});

it("names a conflicting card as a link to its row, and an excluded card too; unknown stays unknown", async () => {
  await render(
    {
      ...neutralSocialPolicy(),
      state: "set",
      massLandDenial: "avoid",
      comboTolerance: "avoid",
      excludedCards: ["Armageddon"],
    },
    tableFit(
      [
        row("massLandDenial", {
          preference: "avoid",
          status: "conflict",
          count: 1,
          cards: [{ name: "Armageddon", quantity: 1 }],
        }),
        row("combos", { preference: "avoid", status: "unknown" }),
        row("stax", { preference: "neutral", count: 2 }),
      ],
      ["Armageddon"],
    ),
  );
  expect(container.textContent).toContain("Mass land denial: avoid · Conflict");
  expect(container.textContent).toContain("Combos: avoid · Unknown");
  expect(container.textContent).toContain("Excluded card: Armageddon · Conflict");
  expect(container.textContent).toContain("2 detected; the cards aren't named.");
  const link = [...container.querySelectorAll("button")].find((button) => button.textContent === "Armageddon");
  const target = container.querySelector<HTMLElement>("[data-entry-id]");
  if (target) target.scrollIntoView = vi.fn();
  link?.click();
  expect(document.activeElement).toBe(target);
});

it("shows unavailable and still lets the policy be edited and saved with a derived state", async () => {
  const save = await render(neutralSocialPolicy(), { status: "missing-card-cache" });
  expect(container.textContent).toContain("Table fit unavailable: card data missing.");
  const submit = [...container.querySelectorAll("button")].find((button) => button.textContent === "Save preferences");
  expect(submit?.disabled).toBe(true);
  const select = container.querySelector("select");
  await act(async () => {
    if (select) {
      select.value = "avoid";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  expect(submit?.disabled).toBe(false);
  await act(async () => container.querySelector("form")?.requestSubmit());
  expect(save).toHaveBeenCalledWith({ ...neutralSocialPolicy(), state: "set", massLandDenial: "avoid" });
});

it("shows the refusal when a save fails", async () => {
  await render(
    neutralSocialPolicy(),
    { status: "missing-card-cache" },
    vi.fn(async () => "The deck changed."),
  );
  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  await act(async () => checkbox?.click());
  await act(async () => container.querySelector("form")?.requestSubmit());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("The deck changed.");
});
