import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const commanderOracleId = "40000000-0000-4000-8000-000000000001";
const cardOracleIds = Array.from(
  { length: 7 },
  (_, index) => `40000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
);

type ValidationMode = "valid" | "invalid" | "failed" | "checking";
type FactsMode = "complete" | "partial" | "long" | "unavailable" | "checking";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function seedCompleteDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entries = Array.from({ length: 100 }, (_, index) => ({
    entryId: randomUUID(),
    name: `Fixture Card ${String(index + 1).padStart(3, "0")}`,
    board: index === 0 ? "commander" : "mainboard",
    quantity: 1,
    identity: {
      state: "known",
      oracleId: index === 0 ? commanderOracleId : cardOracleIds[index % cardOracleIds.length],
    },
    printing: { state: "unlocked" },
  }));
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...document, version: { ...document.version, entries } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

function priceSummary(mode: FactsMode) {
  if (mode === "unavailable")
    return { state: "unavailable" as const, currency: "USD", pricedQuantity: 0, totalQuantity: 100 };
  if (mode === "partial")
    return {
      state: "partial" as const,
      amount: "12.34",
      currency: "USD",
      pricedQuantity: 99,
      totalQuantity: 100,
      unpriced: [{ entryId: "10000000-0000-4000-8000-000000000099", name: "Fixture Card 100", quantity: 1 }],
    };
  return {
    state: "complete" as const,
    amount: mode === "long" ? "123456789012345.67" : "12.34",
    currency: "USD",
    pricedQuantity: 100,
    totalQuantity: 100,
  };
}

function bracketResult(present: boolean) {
  if (!present) return { status: "missing-card-cache" as const };
  return {
    status: "ok" as const,
    pins: {
      kit: { libSha256: "sha256:kit" },
      cardData: { sha256: "sha256:cards" },
      profile: { id: "commander", version: "1", hash: "sha256:profile" },
    },
    bracket: {
      low: 3,
      high: 3,
      text: "3",
      levels: [],
      gameChangers: [],
      extraTurnCount: 0,
      twoCardComboCount: 0,
      sources: [],
      firm: { bracket: 3, confidence: "medium", reasons: [], unchecked: [] },
      rulesVersion: "wotc-brackets-2026-02-09",
    },
  };
}

test("validation summary keeps one fixed line and the add-card bar still at 1280 and 390 @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const width = testInfo.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: 900 });
  const deckId = await seedCompleteDeck(page, `Summary height ${testInfo.project.name} ${Date.now().toString(36)}`);
  const revision = 1;

  let validationMode: ValidationMode = "valid";
  let factsMode: FactsMode = "checking";
  let bracketPresent = true;
  const validationGate = gate();

  await page.route(`**/api/decks/${deckId}/validation?*`, async (route) => {
    const requestedVersionId = new URL(route.request().url()).searchParams.get("versionId");
    if (validationMode === "checking") await validationGate.promise;
    if (validationMode === "failed")
      return route.fulfill({ status: 500, json: { error: "Fixture validation failure" } });
    return route.fulfill({
      json: {
        state: "evaluated",
        deckId,
        deckVersionId: requestedVersionId,
        deckRevision: revision,
        result: {
          schemaVersion: 1,
          state: validationMode === "invalid" ? "invalid" : "valid",
          format: "commander-paper-multiplayer",
          playableQuantity: 100,
          requiredPlayableQuantity: 100,
          issues: validationMode === "invalid" ? ["duplicate-name"] : [],
        },
      },
    });
  });
  await page.route(`**/api/decks/${deckId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const validation =
      validationMode === "valid" || validationMode === "invalid"
        ? {
            state: "evaluated",
            deckId,
            deckVersionId: body.document.version.versionId,
            deckRevision: revision,
            result: {
              schemaVersion: 1,
              state: validationMode,
              format: "commander-paper-multiplayer",
              playableQuantity: 100,
              requiredPlayableQuantity: 100,
              issues: validationMode === "invalid" ? ["duplicate-name"] : [],
            },
          }
        : { state: "not-validated" };
    return route.fulfill({
      response,
      json: { ...body, document: { ...body.document, checks: { ...body.document.checks, validation } } },
    });
  });
  await page.route(`**/api/decks/${deckId}/bracket/refresh`, (route) =>
    route.fulfill({ json: bracketResult(bracketPresent) }),
  );
  await page.route(/\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/, async (route) => {
    try {
      const response = await route.fetch();
      const body = await response.json();
      // No price summary is the checking state; the summary renders its "…" placeholder.
      if (factsMode === "checking") delete body.priceSummary;
      else body.priceSummary = priceSummary(factsMode);
      await route.fulfill({ response, json: body });
    } catch {
      // A reload aborts the previous navigation's facts read; there is nothing left to fulfill.
    }
  });

  const measure = async (label: string, { stableHeader = true }: { stableHeader?: boolean } = {}) => {
    // The stats button joins the header with the facts; wait for it before comparing absolute positions.
    if (stableHeader) await expect(page.getByRole("button", { name: "Deck stats", exact: true })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    const box = await page.evaluate(() => {
      const summary = document.querySelector<HTMLElement>(".deck-validation-summary");
      const line = document.querySelector<HTMLElement>(".deck-validation-line");
      const bar = document.querySelector<HTMLElement>(".deck-construction-controls");
      if (!summary || !line || !bar) throw new Error("Deck summary or add-card bar is missing");
      const summaryRect = summary.getBoundingClientRect();
      const lineRect = line.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      return {
        summaryHeight: summaryRect.height,
        lineHeight: lineRect.height,
        barTop: barRect.top + window.scrollY,
        summaryBottom: summaryRect.bottom + window.scrollY,
        lineScrollWidth: line.scrollWidth,
        lineClientWidth: line.clientWidth,
      };
    });
    return { label, ...box };
  };

  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await expect(page.locator(".deck-validation-summary")).toBeVisible();
  await expect(page.locator(".deck-price-summary")).toHaveText("…");
  const checkingPrice = await measure("price checking", { stableHeader: false });
  factsMode = "complete";
  await page.reload();
  await expect(page.locator(".deck-price-summary")).toHaveText("$12.34");
  await expect(page.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await expect(page.locator(".deck-validation-bracket")).toHaveText("Bracket 3");
  const baseline = await measure("baseline");

  factsMode = "partial";
  await page.reload();
  await expect(page.locator(".deck-price-summary")).toHaveText("$12.34 +1 unpriced");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );

  const expectStable = (
    next: Awaited<ReturnType<typeof measure>>,
    { absoluteBarTop = true }: { absoluteBarTop?: boolean } = {},
  ) => {
    expect(Math.abs(next.summaryHeight - baseline.summaryHeight), `${next.label}: summary height`).toBeLessThanOrEqual(
      0.5,
    );
    expect(Math.abs(next.lineHeight - baseline.lineHeight), `${next.label}: line height`).toBeLessThanOrEqual(0.5);
    // The bar is pinned under the summary; #1406 measures its inset from that bottom edge.
    expect(
      Math.abs(next.barTop - next.summaryBottom - (baseline.barTop - baseline.summaryBottom)),
      `${next.label}: add-card bar gap under the summary`,
    ).toBeLessThanOrEqual(0.5);
    if (absoluteBarTop)
      expect(Math.abs(next.barTop - baseline.barTop), `${next.label}: add-card bar top`).toBeLessThanOrEqual(0.5);
  };

  // While the facts request is in flight the header's stats button is absent too; the bar still tracks the summary.
  expectStable(checkingPrice, { absoluteBarTop: false });

  // A long price truncates in its slot but never wraps the line.
  factsMode = "long";
  await page.reload();
  await expect(page.locator(".deck-price-summary")).toContainText("$123,456,789,012,345.67");
  const longPrice = await measure("long price");
  expectStable(longPrice);
  expect(longPrice.lineScrollWidth).toBeGreaterThanOrEqual(longPrice.lineClientWidth);

  // No current price removes the slot entirely; the line keeps its height.
  factsMode = "unavailable";
  await page.reload();
  await expect(page.locator(".deck-price-summary")).toHaveCount(0);
  expectStable(await measure("price absent"));

  // No bracket estimate removes that slot too.
  factsMode = "complete";
  bracketPresent = false;
  await page.reload();
  await expect(page.locator(".deck-validation-bracket")).toHaveCount(0);
  expectStable(await measure("bracket absent"));

  // Invalid validation adds its issues block below the line; the line itself keeps its height and bar gap.
  bracketPresent = true;
  validationMode = "invalid";
  await page.reload();
  await expect(page.locator(".deck-validation-state--invalid")).toHaveText("Not legal · 1 issue");
  await expect(page.locator(".deck-issues-list li")).toHaveText(["A card has more copies than this deck allows."]);
  const invalid = await measure("invalid validation");
  expect(Math.abs(invalid.lineHeight - baseline.lineHeight), "invalid validation: line height").toBeLessThanOrEqual(
    0.5,
  );
  expect(invalid.summaryHeight).toBeGreaterThan(baseline.summaryHeight);
  expect(
    Math.abs(invalid.barTop - invalid.summaryBottom - (baseline.barTop - baseline.summaryBottom)),
    "invalid validation: add-card bar gap under the summary",
  ).toBeLessThanOrEqual(0.5);

  // The failure case: a very long message ellipsizes rather than adding a second line.
  const longMessage = `A very long validation message ${"that cannot fit on one line ".repeat(12)}`;
  await page.locator(".deck-validation-state-text").evaluate((element, text) => {
    element.textContent = text;
  }, longMessage);
  const longValidation = await measure("long validation message");
  expect(Math.abs(longValidation.lineHeight - baseline.lineHeight), "long message: line height").toBeLessThanOrEqual(
    0.5,
  );
  const textOverflow = await page.locator(".deck-validation-state-text").evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(textOverflow.scrollWidth).toBeGreaterThan(textOverflow.clientWidth);

  // A failed validation is Unknown, with its own popover trigger.
  validationMode = "failed";
  await page.reload();
  await page.locator(".deck-validation-validate").click();
  await expect(page.locator(".deck-validation-state--unknown")).toHaveText("Unknown");
  expectStable(await measure("validation failure"));

  // Checking holds the status in place while the request is in flight.
  validationMode = "checking";
  await page.reload();
  await page.locator(".deck-validation-validate").click();
  await expect(page.locator(".deck-validation-state--checking")).toHaveText("Checking");
  expectStable(await measure("validation checking"));
  validationMode = "valid";
  validationGate.release();

  // Saving keeps the line height while the add-card bar stays put; the failed save does too.
  await page.reload();
  await expect(page.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await openDeckRows(page);
  const saveGate = gate();
  await page.route(`**/api/decks/${deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await saveGate.promise;
    return route.fulfill({ status: 500, json: { error: "Fixture save failure" } });
  });
  await page.getByRole("button", { name: "Increase Fixture Card 002 quantity" }).click();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
  await expect(page.locator(".deck-save-state")).toHaveText("Saving deck changes…");
  expectStable(await measure("saving"));
  saveGate.release();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "failed");
  await expect(page.locator(".deck-save-state")).toHaveText("Changes not saved");
  // The save-failure banner sits above the whole header, so only the summary height and its bar gap are comparable.
  expectStable(await measure("save failure"), { absoluteBarTop: false });
  await page.unroute(`**/api/decks/${deckId}/versions`);

  // A retained deck refresh shows "Refreshing deck…" without moving the bar.
  await page.reload();
  await expect(page.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  const deckReadGate = gate();
  await page.route(`**/api/decks/${deckId}`, async (route) => {
    await deckReadGate.promise;
    return route.continue();
  });
  await page.goBack();
  await expect(page.locator(".deck-save-state")).toHaveText("Refreshing deck…", { timeout: 5000 });
  expectStable(await measure("retained refresh"));
  deckReadGate.release();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
});
