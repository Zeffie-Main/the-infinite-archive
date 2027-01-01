import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";

type Finding = { state: string; reason: string; scope: string; detail?: string };
type SavedDeck = { deckId: string; version: { versionId: string; revision: number; format: string } };

async function writeHeaders(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  return { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
}

async function createCommanderDeck(page: Page, title: string): Promise<SavedDeck> {
  const created = await page.request.post("/api/decks", { headers: await writeHeaders(page), data: { title } });
  expect(created.status(), await created.text()).toBe(201);
  return (await created.json()).document;
}

/** A Modern deck of 60 cards; too few cards would read as "Not legal yet". */
async function createSixtyCardDeck(page: Page, title: string): Promise<SavedDeck> {
  const headers = await writeHeaders(page);
  const created = await page.request.post("/api/decks", { headers, data: { title, format: "modern-paper" } });
  expect(created.status(), await created.text()).toBe(201);
  const saved = await created.json();
  const entry = {
    entryId: randomUUID(),
    name: "Fixture Card",
    board: "mainboard",
    quantity: 60,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" },
  };
  const revised = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers,
    data: {
      document: { ...saved.document, version: { ...saved.document.version, entries: [entry] } },
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(revised.ok(), await revised.text()).toBe(true);
  return (await revised.json()).document;
}

/** The fixture store has no deck-builder card data, so a decided Modern result is stubbed at the wire. */
async function stubLegality(page: Page, deck: SavedDeck, state: "legal" | "illegal", findings: Finding[]) {
  const profileId = "modern-fixture-v1";
  const target = {
    profileId,
    effectiveDate: "2026-09-25",
    catalogSnapshotId: "90000000-0000-4000-8000-000000000001",
    factsSnapshotId: "90000000-0000-4000-8000-000000000002",
  };
  await page.route(`**/api/decks/${deck.deckId}/legality?*`, (route) =>
    route.fulfill({
      json: {
        state: "evaluated",
        deckId: deck.deckId,
        deckVersionId: deck.version.versionId,
        deckRevision: deck.version.revision,
        ...target,
        result: {
          schemaVersion: 1,
          state,
          ...target,
          deckSize: { state: "known", value: { min: 60, max: null } },
          cardDataDate: "2026-12-20",
          findings: findings.map((finding) => ({ ...finding, profileId })),
        },
      },
    }),
  );
}

test("a Modern deck made in the dialog is Unknown without card legality data, and shows no Commander controls", async ({
  page,
}) => {
  await page.goto("/#decks");
  await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create new deck" });
  await dialog.getByRole("textbox", { name: "Deck name" }).fill(`Modern ${Date.now()}`);
  await dialog.getByRole("combobox", { name: "Deck format" }).selectOption({ label: "Modern" });
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toBeHidden();

  const summary = page.getByLabel("Deck validation summary");
  await expect(summary).toContainText("Modern·0 cards · 0 sideboard");
  await expect(summary).toContainText("Unknown");
  await expect(summary).not.toContainText(/Commander|\/100|Bracket|Validate|\bLegal\b/);
  await expect(page.getByRole("button", { name: "Build mode" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Commander/ })).toHaveCount(0);

  await page.reload();
  await expect(summary).toContainText("Modern·0 cards · 0 sideboard");
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  const report = page.getByRole("dialog", { name: "Validation report" });
  await expect(report).toContainText("Legality check unavailable right now.");
  await expect(report).not.toContainText(/commander|color identity|\/100/i);
});

test("a legal Modern deck names the rules and the card data it used", async ({ page }) => {
  const deck = await createSixtyCardDeck(page, `Modern legal ${Date.now()}`);
  await stubLegality(page, deck, "legal", [
    { state: "legal", reason: "format-mismatch", scope: "deck" },
    { state: "legal", reason: "deck-size", scope: "deck" },
  ]);
  await page.goto(`/#decks/${deck.deckId}`);
  await expect(page.getByLabel("Deck validation summary")).toContainText("Legal");
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Validation report" })).toContainText(
    "60 cards · 0 sideboard · Modern rules of 2026-09-25 · per Scryfall card data of 2026-12-20",
  );
});

test("an illegal Modern deck lists one plain line per problem", async ({ page }) => {
  const deck = await createSixtyCardDeck(page, `Modern illegal ${Date.now()}`);
  const problems = [
    { reason: "deck-size", detail: "The sideboard contains 16 cards; at most 15 are allowed." },
    { reason: "copy-limit", detail: "5 copies of Fixture Bolt; at most 4 are allowed." },
    { reason: "banned-card", detail: "Fixture Twin is banned in Modern." },
    { reason: "not-legal-in-format", detail: "Fixture Ring is not legal in Modern." },
  ];
  await stubLegality(
    page,
    deck,
    "illegal",
    problems.map((problem) => ({ ...problem, state: "illegal", scope: "deck" })),
  );
  await page.goto(`/#decks/${deck.deckId}`);
  await expect(page.getByLabel("Deck validation summary")).toContainText("Not legal · 4 issues");
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  const report = page.getByRole("dialog", { name: "Validation report" });
  for (const { detail } of problems) await expect(report.getByText(detail, { exact: true })).toHaveCount(1);
});

test("switching a deck to Modern and back keeps its cards and appends one version each time", async ({ page }) => {
  const title = `Modern switch ${Date.now()}`;
  const deck = await createCommanderDeck(page, title);
  await page.goto("/#decks");
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill(title);
  const tile = page.locator(".deck-tile", { hasText: title });
  const change = async (format: string, question: string) => {
    await page.getByRole("button", { name: `${title} options`, exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit deck" });
    await dialog.getByRole("combobox", { name: "Format", exact: true }).selectOption(format);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByRole("alertdialog")).toContainText(question);
    await dialog.getByRole("button", { name: "Change format", exact: true }).click();
    await expect(dialog).toBeHidden();
    return (await (await page.request.get(`/api/decks/${deck.deckId}`)).json()).document;
  };

  const modern = await change("modern-paper", "Change format from Commander to Modern?");
  expect(modern.version).toMatchObject({ revision: 2, format: "modern-paper" });
  await expect(tile).toContainText("Modern deck");
  await expect(tile).not.toContainText("Needs validation");
  await expect(tile.getByRole("img", { name: /commander/i })).toHaveCount(0);

  const back = await change("commander-paper-multiplayer", "Change format from Modern to Commander?");
  expect(back.version).toMatchObject({ revision: 3, format: "commander-paper-multiplayer" });
  await tile.click();
  await expect(page.getByLabel("Deck validation summary")).toContainText("Commander·0/100 cards");
});
