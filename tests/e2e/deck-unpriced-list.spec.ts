import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { seedDeckEntries } from "./build-seed.js";

const oracleId = (index: number) => `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const printingId = (index: number) => `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

test("clicking unpriced lists the unpriced cards below validation errors @mobile", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const title = `Unpriced list ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { deckId } = await seedDeckEntries(page, title, [
    { name: "Fixture Art 01", quantity: 1, board: "commander", oracleId: oracleId(1), printingId: printingId(1) },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: oracleId(2), printingId: printingId(2) },
    { name: "Fixture Art 03", quantity: 1, board: "mainboard", oracleId: oracleId(3), printingId: printingId(3) },
    { name: "Fixture Art 04", quantity: 97, board: "mainboard", oracleId: oracleId(4), printingId: printingId(4) },
  ]);
  const created = await page.request.get(`/api/decks/${deckId}`);
  expect(created.ok(), await created.text()).toBe(true);
  const deckDocument = (await created.json()).document as {
    version: { entries: Array<{ entryId: string; name: string; quantity: number }> };
  };
  const entries = deckDocument.version.entries;
  const unpricedNames = new Set(["Fixture Art 02", "Fixture Art 03"]);

  await page.route(`**/api/decks/${deckId}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const versionId = body.document.version.versionId;
    return route.fulfill({
      response,
      json: {
        ...body,
        document: {
          ...body.document,
          checks: {
            ...body.document.checks,
            validation: {
              state: "evaluated",
              deckId,
              deckVersionId: versionId,
              deckRevision: 1,
              result: {
                schemaVersion: 1,
                state: "invalid",
                format: "commander-paper-multiplayer",
                playableQuantity: 100,
                requiredPlayableQuantity: 100,
                issues: ["commander-shape", "duplicate-name", "off-color"],
                issueOracleIds: { "duplicate-name": [oracleId(3)], "off-color": [oracleId(4)] },
              },
            },
          },
        },
      },
    });
  });

  let priceMode: "partial" | "complete" | "unavailable" = "partial";
  await page.route(/\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (priceMode === "unavailable") {
      body.priceSummary = { state: "unavailable", currency: "USD", pricedQuantity: 0, totalQuantity: 100 };
    } else if (priceMode === "complete") {
      body.priceSummary = {
        state: "complete",
        amount: "12.34",
        currency: "USD",
        pricedQuantity: 100,
        totalQuantity: 100,
      };
    } else {
      const artByEntry = new Map(
        (
          body.facts as Array<{ entryId: string; art?: { state: string; setCode?: string; collectorNumber?: string } }>
        ).map((fact) => [fact.entryId, fact.art?.state === "known" ? fact.art : undefined]),
      );
      const unpriced = entries
        .filter((entry) => unpricedNames.has(entry.name))
        .map((entry) => {
          const art = artByEntry.get(entry.entryId);
          return {
            entryId: entry.entryId,
            name: entry.name,
            quantity: entry.quantity,
            ...(art ? { setCode: art.setCode, collectorNumber: art.collectorNumber } : {}),
          };
        });
      body.priceSummary = {
        state: "partial",
        amount: "12.34",
        currency: "USD",
        pricedQuantity: 98,
        totalQuantity: 100,
        unpriced,
      };
    }
    await route.fulfill({ response, json: body });
  });
  const factsLoaded = () =>
    page.waitForResponse((response) =>
      /\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/.test(new URL(response.url()).pathname),
    );

  await page.goto(`/#decks/${deckId}`);
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  await expect(summary.locator(".deck-price-summary")).toHaveText("$12.34 +2 unpriced");
  const button = summary.locator(".deck-unpriced-toggle");
  await expect(button).toBeVisible();
  await expect(button).toHaveText("unpriced");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  const box = summary.locator(".deck-unpriced");
  await expect(box).toBeHidden();
  await expect(summary.locator(".deck-issues")).toBeVisible();

  const decoration = () =>
    button.evaluate((element) => {
      const style = getComputedStyle(element);
      return { line: style.textDecorationLine, style: style.textDecorationStyle };
    });
  expect(await decoration()).toMatchObject({ line: "none" });
  await button.hover();
  await expect.poll(async () => (await decoration()).style).toBe("dotted");
  expect((await decoration()).line).toBe("underline");
  await expect(box).toBeHidden();
  await page.mouse.move(0, 0);

  // Unpriced opened first; validation issues stay above it.
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(box).toBeVisible();
  const region = summary.getByRole("region", { name: "Unpriced cards" });
  await expect(region).toBeVisible();
  await expect(region.locator(".deck-unpriced-list li")).toHaveText([
    "Fixture Art 02 ×1 (ART #A02)",
    "Fixture Art 03 ×1 (ART #A03)",
  ]);
  const order = async () => {
    const issues = summary.locator(".deck-issues");
    const [issuesBox, unpricedBox] = await Promise.all([issues.boundingBox(), box.boundingBox()]);
    expect(issuesBox && unpricedBox).toBeTruthy();
    expect(issuesBox!.y + issuesBox!.height).toBeLessThanOrEqual(unpricedBox!.y + 1);
    const domOrder = await page.evaluate(() => {
      const issuesElement = document.querySelector(".deck-issues");
      const unpricedElement = document.querySelector(".deck-unpriced");
      return Boolean(
        issuesElement &&
          unpricedElement &&
          issuesElement.compareDocumentPosition(unpricedElement) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
    });
    expect(domOrder).toBe(true);
  };
  await order();
  const labelColor = await box.locator(".deck-unpriced-label").evaluate((element) => getComputedStyle(element).color);
  expect(labelColor).not.toBe("rgb(237, 131, 116)");

  // Open the validation issues while the unpriced box is already open.
  const issuesToggle = summary.locator(".deck-issues-toggle");
  await issuesToggle.click();
  await expect(issuesToggle).toHaveAttribute("aria-expanded", "true");
  await order();
  expect((await new AxeBuilder({ page }).include(".deck-validation-summary").analyze()).violations).toEqual([]);

  // Clicking the word again hides the box; keyboard activation toggles it back.
  await button.click();
  await expect(box).toBeHidden();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(box).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(box).toBeHidden();
  await expect(button).toHaveAttribute("aria-expanded", "false");

  // Validation opened first: open order is reversed after reload and order still holds.
  await page.reload();
  await expect(summary.locator(".deck-price-summary")).toHaveText("$12.34 +2 unpriced");
  await expect(summary.locator(".deck-issues-toggle")).toHaveText("Show 2 more");
  await summary.locator(".deck-issues-toggle").click();
  await expect(summary.locator(".deck-issues-toggle")).toHaveAttribute("aria-expanded", "true");
  await summary.locator(".deck-unpriced-toggle").click();
  await order();

  // Failure case: zero unpriced shows no word and no box.
  priceMode = "complete";
  const completeFacts = factsLoaded();
  await page.reload();
  await completeFacts;
  await expect(summary.locator(".deck-price-summary")).toHaveText("$12.34");
  await expect(summary.locator(".deck-unpriced-toggle")).toHaveCount(0);
  await expect(summary.locator(".deck-unpriced")).toHaveCount(0);
  priceMode = "unavailable";
  const unavailableFacts = factsLoaded();
  await page.reload();
  await unavailableFacts;
  await expect(summary.locator(".deck-price-summary")).toHaveCount(0);
  await expect(summary.locator(".deck-unpriced-toggle")).toHaveCount(0);
  await expect(summary.locator(".deck-unpriced")).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
});
