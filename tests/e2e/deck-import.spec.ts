import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const seriousViolations = async (page: Page, include: string) => {
  const accessibility = await new AxeBuilder({ page }).include(include).analyze();
  return accessibility.violations.filter(
    (violation) => violation.impact === "critical" || violation.impact === "serious",
  );
};

test("deck import keeps the square sheet accessible at 1280 and 390 and reports unmatched lines @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#decks");
    await page.getByRole("button", { name: "Import", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Import a deck" });
    await expect(dialog).toBeVisible();
    const deckList = dialog.getByLabel("Deck list");
    await expect(deckList).toBeVisible();
    await expect(deckList).toBeFocused();
    // The Tab cycle includes the Deck list textarea and wraps from the last
    // enabled control back to it.
    await dialog.getByRole("button", { name: "Cancel", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(deckList).toBeFocused();
    // Both importers announce the file picker by its visible label.
    await expect(dialog.getByLabel("From file", { exact: true })).toHaveAttribute("type", "file");
    await expect(dialog.getByText("From file", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Paste", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Review import", exact: true })).toBeVisible();
    await expect(dialog.getByText("Card name language")).toHaveCount(0);
    expect(await seriousViolations(page, ".deck-import-sheet")).toEqual([]);
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.viewport);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }

  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/#decks");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const importDialog = page.getByRole("dialog", { name: "Import a deck" });
  await importDialog.getByLabel("Deck list").fill("1 Fixture Ar 01\n1 Definitely Not A Card");
  await importDialog.getByRole("button", { name: "Review import", exact: true }).click();
  await expect(importDialog.getByLabel("Deck name")).toBeVisible();
  await expect(importDialog.getByLabel("Deck format")).toHaveValue("commander-paper-multiplayer");
  await expect(importDialog.getByText("1 line could not be matched or parsed")).toBeVisible();
  await expect(importDialog.getByLabel("Spelling adaptations")).toContainText("Fixture Ar 01 → Fixture Art 01");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await seriousViolations(page, ".deck-import-sheet")).toEqual([]);

  // Earlier imports in this lane's shared store also carry the default title (#1822).
  const decksBefore = await (await page.request.get("/api/decks")).json();
  const existingIds = new Set(decksBefore.decks.map((deck: { deckId: string }) => deck.deckId));
  await importDialog.getByRole("button", { name: "Create deck", exact: true }).click();
  const result = page.getByRole("dialog", { name: "Import result" });
  await expect(result).toBeVisible();
  await expect(result.getByText("Line 2: 1 Definitely Not A Card")).toBeVisible();
  await expect(result.getByText("Correct lines: 1 / 2")).toBeVisible();
  await expect(result.getByLabel("Spelling adaptations")).toContainText("Fixture Ar 01 → Fixture Art 01");
  expect(await seriousViolations(page, ".deck-import-result-sheet")).toEqual([]);
  await result.getByRole("button", { name: "OK", exact: true }).click();
  await expect(result).toBeHidden();
  await expect(page.getByRole("heading", { name: "Imported deck", exact: true })).toBeVisible();
  // A set-less deck line stores the Cards-tab default printing for the adapted
  // name, so the deck row carries an exact printing instead of the newest one.
  const deckList = await (await page.request.get("/api/decks")).json();
  const imported = deckList.decks.find(
    (deck: { deckId: string; title?: string }) => deck.title === "Imported deck" && !existingIds.has(deck.deckId),
  );
  expect(imported, "the imported deck is listed").toBeTruthy();
  const importedDetail = await (await page.request.get(`/api/decks/${imported.deckId}`)).json();
  expect(importedDetail.document.version.entries).toMatchObject([
    {
      name: "Fixture Art 01",
      identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
      printing: { state: "printing", printingId: "30000000-0000-4000-8000-000000000001" },
    },
  ]);
  await page.screenshot({ path: testInfo.outputPath("deck-import-result.png") });
});

test("imports a CSV and reports an unknown card", async ({ page }) => {
  await page.goto("/#decks");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import a deck" });
  await dialog.getByLabel("From file", { exact: true }).setInputFiles({
    name: "authored.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Count,Name,Edition,Collector Number,Board\n1,Fixture Art 01,,,mainboard\n1,Fixture Art 02,,,mainboard\n1,Definitely Not A Card,,,mainboard",
    ),
  });
  await dialog.getByRole("button", { name: "Review import", exact: true }).click();
  await expect(dialog.getByLabel("Deck name")).toBeVisible();
  await expect(dialog.getByText("1 line could not be matched or parsed")).toBeVisible();
  await dialog.getByRole("button", { name: "Create deck", exact: true }).click();
  const result = page.getByRole("dialog", { name: "Import result" });
  await expect(result.getByText("Line 4: 1,Definitely Not A Card,,,mainboard")).toBeVisible();
  await expect(result.getByText("Correct lines: 2 / 3")).toBeVisible();
});

test("previews the saved count and each omitted line with its reason before creating", async ({ page }) => {
  await page.goto("/#decks");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import a deck" });
  await dialog
    .getByLabel("Deck list")
    .fill(
      "0 Fixture Art 01\n-4 Fixture Art 01\n2 Fixture Art 02\n1 Card Not Known\n99999999999999999999 Fixture Art 01",
    );
  await dialog.getByRole("button", { name: "Review import", exact: true }).click();
  await expect(dialog.getByText("Will be saved: 1 line · 2 copies (Mainboard 2)")).toBeVisible();
  const omitted = dialog.getByLabel("Lines that will be left out");
  await expect(omitted.getByRole("listitem")).toHaveCount(4);
  await expect(omitted).toContainText("Line 4: 1 Card Not Known (No catalog match");
  await dialog.getByRole("button", { name: "Create deck", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Import result" }).getByText("Correct lines: 1 / 5")).toBeVisible();
});
