import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { closeMaintenance, maintenancePopover, settingsNavItem } from "./maintenance-helpers.js";

const catalogSnapshotId = "90000000-0000-4000-8000-000000000001";
const factsSnapshotId = "90000000-0000-4000-8000-000000000002";
const profileId = "commander-report-fixture-v1";

async function prepare(
  page: Page,
  scenario: "valid" | "unknown" = "valid",
  issues: string[] = scenario === "unknown" ? ["copy-facts-unknown", "card-color-unknown"] : [],
) {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Validation report ${Date.now()}` },
  });
  expect(created.ok()).toBe(true);
  const saved = await created.json();
  // A valid header needs a Commander and 100 draft playable cards, even though this spec mocks the result.
  const entries = Array.from({ length: 100 }, (_, index) => ({
    entryId: randomUUID(),
    name: index === 0 ? "Fixture Commander" : `Fixture Card ${String(index).padStart(2, "0")}`,
    board: index === 0 ? "commander" : "mainboard",
    quantity: 1,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" },
  }));
  const revised = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: {
      document: { ...saved.document, version: { ...saved.document.version, entries } },
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(revised.ok(), await revised.text()).toBe(true);
  const document = (await revised.json()).document;
  await page.route(`**/api/decks/${document.deckId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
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
              deckId: document.deckId,
              deckVersionId: body.document.version.versionId,
              deckRevision: document.version.revision,
              catalogSnapshotId,
              factsSnapshotId,
              result: {
                schemaVersion: 1,
                state: scenario,
                format: "commander-paper-multiplayer",
                playableQuantity: 100,
                requiredPlayableQuantity: 100,
                issues,
              },
            },
          },
        },
      },
    });
  });
  return document;
}

function report(
  document: { deckId: string; version: { versionId: string } },
  state: "legal" | "illegal" | "unknown" | "unsupported",
) {
  return {
    state: "evaluated",
    deckId: document.deckId,
    deckVersionId: document.version.versionId,
    deckRevision: 1,
    profileId,
    effectiveDate: "2026-09-25",
    catalogSnapshotId,
    factsSnapshotId,
    result: {
      schemaVersion: 1,
      state,
      profileId,
      effectiveDate: "2026-09-25",
      catalogSnapshotId,
      factsSnapshotId,
      findings:
        state === "illegal"
          ? [
              { state: "illegal", reason: "commander-count", profileId, scope: "deck", detail: "Set a Commander." },
              {
                state: "unknown",
                reason: "banned-list-unknown",
                profileId,
                scope: "deck",
                detail: "Missing banned-list facts.",
              },
              {
                state: "unsupported",
                reason: "pre-game-choice-unsupported",
                profileId,
                scope: "deck",
                detail: "Choice needs review.",
              },
              { state: "legal", reason: "deck-size", profileId, scope: "deck", detail: "100 playable cards." },
            ]
          : [
              {
                state,
                reason:
                  state === "legal"
                    ? "deck-size"
                    : state === "unknown"
                      ? "banned-list-unknown"
                      : "pre-game-choice-unsupported",
                profileId,
                scope: "deck",
                detail: "Fixture check detail.",
              },
            ],
    },
  };
}

test("a Scryfall-derived date is labelled as Scryfall card data", async ({ page }) => {
  const document = await prepare(page);
  const base = report(document, "legal");
  await page.route(`**/api/decks/${document.deckId}/legality?*`, (route) =>
    route.fulfill({ json: { ...base, result: { ...base.result, scryfallDataDate: true } } }),
  );
  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Validation report", exact: true });
  await expect(dialog.getByRole("status")).toContainText("100/100 cards · per Scryfall card data of 2026-09-25");
  await expect(dialog).not.toContainText("Commander rules of 2026-09-25");
});

test("Validation report is discoverable, lazy, retryable and keyboard accessible with source pins @mobile", async ({
  page,
}, info) => {
  const document = await prepare(page);
  let requests = 0;
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(request.url());
  });
  await page.route(`**/api/decks/${document.deckId}/legality?*`, (route) => {
    requests++;
    expect(new URL(route.request().url()).searchParams.get("versionId")).toBe(document.version.versionId);
    return requests === 1
      ? route.fulfill({ status: 503, json: { error: "Report fixture failure" } })
      : route.fulfill({ json: report(document, "illegal") });
  });
  await page.goto(`/#decks/${document.deckId}`);
  const status = page.locator(".deck-validation-state--valid");
  await expect(status).toBeVisible();
  expect(await status.evaluate((element) => element.tagName)).toBe("SPAN");
  expect(await status.evaluate((element) => getComputedStyle(element).textDecorationLine)).toBe("none");
  expect(await status.evaluate((element) => getComputedStyle(element).color)).toBe("rgb(111, 211, 139)");
  await expect(
    page.getByLabel("Deck validation summary").getByRole("button", { name: "Validation report" }),
  ).toHaveCount(0);
  const trigger = page.getByRole("button", { name: "Validation report", exact: true });
  const secondaryActions = page.locator(".deck-secondary-actions");
  await expect(secondaryActions.getByText("Version history", { exact: true })).toBeVisible();
  await expect(secondaryActions.getByRole("button", { name: "Validation report", exact: true })).toBeVisible();
  expect(await trigger.evaluate((element) => getComputedStyle(element).fontSize)).toBe(
    await secondaryActions.locator("summary").evaluate((element) => getComputedStyle(element).fontSize),
  );
  expect(requests).toBe(0);
  await trigger.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `.local/validation-report-entry-${info.project.name}.png` });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Validation report", exact: true });
  const close = dialog.getByRole("button", { name: "Close deck validation" });
  await expect(close).toBeFocused();
  await expect(dialog).toContainText("Report fixture failure");
  expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe("hidden");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("status")).toContainText("Not legal: 1 thing to fix");
  await expect(dialog.getByRole("status")).toContainText("100/100 cards · Commander rules of 2026-09-25");
  await expect(dialog.locator(".deck-legality-body > .deck-legality-issues li")).toHaveCount(1);
  await expect(dialog.locator(".deck-legality-body > .deck-legality-issues li")).toHaveText(
    "Commander countSet a Commander.",
  );
  // Unknown and unsupported checks are listed apart from passes; IDs stay folded away.
  await expect(dialog.getByText("Couldn't check 2")).toBeVisible();
  await expect(dialog.getByText("1 check passed")).toBeVisible();
  for (const id of [document.version.versionId, factsSnapshotId, catalogSnapshotId, profileId]) {
    await expect(dialog.getByText(id)).toBeHidden();
  }
  const details = dialog.locator("summary", { hasText: /^Details$/ });
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(details).toBeFocused();
  await page.keyboard.press("Enter");
  const provenance = dialog.getByLabel("Report details");
  await expect(provenance).toContainText(document.version.versionId);
  await expect(provenance).not.toContainText(profileId);
  await expect(provenance).toContainText(catalogSnapshotId);
  await expect(provenance).not.toContainText(factsSnapshotId);
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const axe = await new AxeBuilder({ page }).include(".deck-validation-modal").analyze();
  expect(axe.violations).toEqual([]);
  for (const viewport of [
    { width: 1280, height: 540 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const box = await dialog.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    // Page overflow does not catch a snapshot ID painting over its adjacent field.
    expect(
      await dialog.locator(".deck-legality-provenance dd").evaluateAll((values) =>
        values.every((value) => {
          const field = value.parentElement!.getBoundingClientRect();
          const walker = document.createTreeWalker(value, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            if (!node.textContent?.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            if (
              [...range.getClientRects()].some(
                (line) => line.left < field.left || line.right > field.right || line.bottom > field.bottom,
              )
            )
              return false;
          }
          return true;
        }),
      ),
    ).toBe(true);
    // At most one: the slimmer report may fit without scrolling, but never nests scroll regions.
    expect(
      await dialog.evaluate(
        (element) =>
          [element, ...element.querySelectorAll<HTMLElement>("*")].filter(
            (node) => node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY),
          ).length,
      ),
    ).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize(
    info.project.name === "chromium-mobile" ? { width: 390, height: 844 } : { width: 1280, height: 720 },
  );
  await page.screenshot({ path: `.local/validation-report-${info.project.name}.png` });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.style.overflow)).not.toBe("hidden");
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect(requests).toBe(2);
  await page.mouse.click(1, 1);
  await expect(dialog).toBeHidden();
  expect(writes.filter((url) => !url.endsWith("/bracket/refresh"))).toEqual([]);
});

test("Validation report distinguishes legal, unknown, unsupported and unavailable profile results", async ({
  page,
}) => {
  const document = await prepare(page);
  let scenario: "legal" | "unknown" | "unsupported" | "unavailable" | "wrong-version" = "legal";
  await page.route(`**/api/decks/${document.deckId}/legality?*`, (route) => {
    if (scenario === "unavailable")
      return route.fulfill({
        json: {
          state: "unavailable",
          reason: "no-active-profile",
          deckId: document.deckId,
          deckVersionId: document.version.versionId,
          deckRevision: 1,
        },
      });
    const body = report(document, scenario === "wrong-version" ? "legal" : scenario);
    if (scenario === "wrong-version") body.deckVersionId = factsSnapshotId;
    return route.fulfill({ json: body });
  });
  for (const value of ["legal", "unknown", "unsupported", "unavailable", "wrong-version"] as const) {
    scenario = value;
    await page.goto(`/#decks/${document.deckId}`);
    await page.reload();
    await page.getByRole("button", { name: "Validation report", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Validation report", exact: true });
    await expect(dialog).toContainText(
      value === "legal"
        ? "Ready to play"
        : value === "unknown" || value === "unsupported"
          ? "Can't check legality yet"
          : value === "unavailable"
            ? "Legality check unavailable right now."
            : "another saved version",
    );
    if (value === "unknown" || value === "unsupported") await expect(dialog).toContainText("Couldn't check 1");
    if (value === "legal") await expect(dialog).toContainText("1 check passed");
    if (value === "legal")
      expect(
        await dialog
          .locator(".deck-legality-headline--legal")
          .evaluate((element) => getComputedStyle(element).borderLeftColor),
      ).toBe("rgb(105, 190, 133)");
    await expect(dialog).not.toContainText(/rules list|profile|facts snapshot|Maintenance|Settings/i);
    if (value !== "legal") await expect(dialog.locator(".deck-legality-headline--legal")).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
});

test("Validation report cancels loading and ignores a late result after reopening", async ({ page }) => {
  const document = await prepare(page);
  let requests = 0;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/legality?*`, async (route) => {
    const request = ++requests;
    if (request === 1) await delayed;
    await route.fulfill({ json: report(document, request === 1 ? "legal" : "unknown") }).catch(() => {});
  });
  await page.goto(`/#decks/${document.deckId}`);
  const trigger = page.getByRole("button", { name: "Validation report", exact: true });
  const dialog = page.getByRole("dialog", { name: "Validation report", exact: true });
  try {
    await trigger.click();
    await expect(dialog).toContainText("Checking this saved version");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog).toContainText("Can't check legality yet");
  } finally {
    release();
  }
  await expect(dialog.locator(".deck-legality-headline--legal")).toHaveCount(0);
  expect(requests).toBe(2);
  await page.goBack();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.style.overflow)).not.toBe("hidden");
});

test("Unknown reasons open as a popover by pointer and keyboard, and Fix now opens card data @mobile", async ({
  page,
}) => {
  const document = await prepare(page, "unknown");
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(request.url());
  });
  await page.goto(`/#decks/${document.deckId}`);
  const summary = page.getByLabel("Deck validation summary");
  const trigger = summary.locator(".deck-validation-state--unknown .deck-validation-state-trigger");
  const popover = page.getByRole("group", { name: "Why validation is unknown", exact: true });
  await expect(summary.locator(".deck-validation-state--unknown")).toHaveText("Unknown");
  await expect(popover).toHaveCount(0);

  // Opening by pointer, one reason per line.
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(popover).toBeVisible();
  await expect(popover.locator(".deck-validation-reasons > li")).toHaveCount(2);
  await expect(popover.locator(".deck-validation-reasons > li > strong").first()).toHaveText(
    "Card type or copy-permission facts are incomplete.",
  );
  // Close before each resize so the fixed popover is not dismissed mid-measurement.
  const applyViewport = async (width: number, height: number) => {
    const current = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    if (current.width === width && current.height === height) return;
    // A resize re-hovers whatever is under the still pointer; the stats preview would cover the label.
    await page.mouse.move(1, 1);
    const resized = page.evaluate(
      () => new Promise<void>((resolve) => window.addEventListener("resize", () => resolve(), { once: true })),
    );
    await page.setViewportSize({ width, height });
    await resized;
    await page.waitForTimeout(100);
  };
  const popoverBounds = () =>
    popover.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, width: box.width };
    });
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await applyViewport(viewport.width, viewport.height);
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(popover).toBeVisible();
    const bounds = await popoverBounds();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const axe = await new AxeBuilder({ page }).include(".deck-validation-popover").analyze();
    expect(axe.violations).toEqual([]);
    await trigger.click();
    await expect(popover).toHaveCount(0);
  }
  await applyViewport(1280, 720);
  await trigger.click();
  await expect(popover).toBeVisible();
  await page.screenshot({ path: `.local/validation-reasons-${test.info().project.name}.png` });

  // Escape closes and returns focus; Enter and Space open and close by keyboard.
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();
  await page.keyboard.press("Space");
  await expect(popover).toHaveCount(0);

  // A second click and an outside click close it too.
  await trigger.click();
  await trigger.click();
  await expect(popover).toHaveCount(0);
  await trigger.click();
  await page.mouse.click(1, 1);
  await expect(popover).toHaveCount(0);

  // Fix now for missing facts lands on the existing card-data screen and the popover closes.
  await trigger.click();
  await popover.getByRole("button", { name: "Fix now", exact: true }).first().click();
  const settings = maintenancePopover(page);
  await expect(settings).toBeVisible();
  await expect(settingsNavItem(page, "Card updates")).toHaveAttribute("aria-current", "page");
  expect(page.url()).toContain("#settings/card-data");
  await closeMaintenance(page);
  await expect(page.getByLabel("Deck validation summary")).toBeVisible();
  await expect(popover).toHaveCount(0);
  expect(writes.filter((url) => !url.endsWith("/bracket/refresh"))).toEqual([]);
});

test("Fix now for an unresolved identity focuses the first unmatched deck row", async ({ page }) => {
  const document = await prepare(page, "unknown", ["identity-unknown"]);
  await page.goto(`/#decks/${document.deckId}`);
  const summary = page.getByLabel("Deck validation summary");
  await summary.locator(".deck-validation-state-trigger").click();
  const popover = page.getByRole("group", { name: "Why validation is unknown", exact: true });
  await expect(popover).toContainText("One or more card identities are unresolved.");
  const entryId = document.version.entries[0].entryId;
  await popover.getByRole("button", { name: "Fix now", exact: true }).click();
  await expect(page.locator(`[data-entry-id="${entryId}"]`).first()).toBeFocused();
  await expect(popover).toHaveCount(0);
});

test("No format creates by keyboard, survives reload and shows a neutral legality result", async ({ page }, info) => {
  await page.goto("/#decks");
  await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create new deck" });
  const name = dialog.getByRole("textbox", { name: "Deck name" });
  await name.fill(`No format ${info.project.name} ${Date.now()}`);
  await name.focus();
  await page.keyboard.press("Tab");
  const select = dialog.getByRole("combobox", { name: "Deck format" });
  await expect(select).toBeFocused();
  await expect(select).toHaveValue("commander-paper-multiplayer");
  await select.selectOption("no-format");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  const summary = page.getByLabel("Deck validation summary");
  await expect(summary).toContainText("No format");
  await page.reload();
  await expect(summary).toContainText("No format");
  let legalityRequests = 0;
  await page.route(/\/api\/decks\/[^/]+\/legality/, (route) => {
    legalityRequests++;
    return route.continue();
  });
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  const report = page.getByRole("dialog", { name: "Validation report" });
  await expect(report).toContainText("No format: Commander legality does not apply");
  await expect(report).not.toContainText(/\/100|\bValid\b/);
  expect(legalityRequests).toBe(1);
});

test("No format legality is refused without changing the deck; invalid formats are refused", async ({ page }) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const invalid = await page.request.post("/api/decks", {
    headers,
    data: { title: "Invalid format", format: "invented" },
  });
  expect(invalid.status()).toBe(400);
  expect((await invalid.json()).code).toBe("invalid-deck-format");
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `No format API ${Date.now()}`, format: "no-format" },
  });
  expect(created.status()).toBe(201);
  const document = (await created.json()).document;
  const before = await (await page.request.get(`/api/decks/${document.deckId}`)).json();
  const legality = await page.request.get(
    `/api/decks/${document.deckId}/legality?versionId=${document.version.versionId}`,
  );
  expect(legality.status()).toBe(200);
  expect(await legality.json()).toMatchObject({
    state: "unsupported-format",
    format: "no-format",
    deckId: document.deckId,
    deckVersionId: document.version.versionId,
    deckRevision: document.version.revision,
  });
  const after = await (await page.request.get(`/api/decks/${document.deckId}`)).json();
  expect(after.document).toEqual(before.document);
  const validation = await (
    await page.request.get(`/api/decks/${document.deckId}/validation?versionId=${document.version.versionId}`)
  ).json();
  expect(validation).toEqual({ state: "not-validated" });
});

test("No format store upgrade refusal remains readable in the create dialog", async ({ page }) => {
  await page.goto("/#decks");
  await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create new deck" });
  await dialog.getByRole("combobox", { name: "Deck format" }).selectOption("no-format");
  await page.route("**/api/decks", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 409,
          json: { code: "deck-format-upgrade-required", error: "internal upgrade failure" },
        })
      : route.continue(),
  );
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("store needs an upgrade");
  await expect(dialog).toBeVisible();
});

test("Edit deck changes format through one confirmed revision and revalidates both ways", async ({ page }) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const title = `Format change ${Date.now()}`;
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok()).toBe(true);
  const original = (await created.json()).document;
  await page.goto("/#decks");
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill(title);
  const tile = page.locator(".deck-tile", { hasText: title });
  await expect(tile).toHaveCount(1);

  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
  });

  const openEditor = async () => {
    await page.getByRole("button", { name: `${title} options`, exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    return page.getByRole("dialog", { name: "Edit deck" });
  };

  let dialog = await openEditor();
  const format = dialog.getByRole("combobox", { name: "Format", exact: true });
  await expect(format).toHaveValue("commander-paper-multiplayer");
  await expect(dialog.locator(".deck-image-preview-copy")).toContainText("Commander");
  await format.selectOption("no-format");
  await expect(dialog.locator(".deck-image-preview-copy")).toContainText("No format");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  let confirm = dialog.getByRole("alertdialog");
  await expect(confirm).toContainText("Change format from Commander to No format?");
  await expect(confirm).toContainText("Cards and collection are not moved.");
  const change = confirm.getByRole("button", { name: "Change format", exact: true });
  await expect(change).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(dialog).toBeVisible();
  expect(writes.filter((url) => !url.endsWith("/bracket/refresh"))).toEqual([]);

  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  confirm = dialog.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Change format", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();

  const changed = (await (await page.request.get(`/api/decks/${original.deckId}`)).json()).document;
  expect(changed.version).toMatchObject({
    revision: 2,
    previousVersionId: original.version.versionId,
    format: "no-format",
  });
  const firstHistory = (await (await page.request.get(`/api/decks/${original.deckId}/versions`)).json()).versions;
  expect(firstHistory).toHaveLength(2);
  const firstVersion = await page.request.get(`/api/decks/${original.deckId}/versions/${original.version.versionId}`);
  expect((await firstVersion.json()).document.version.format).toBe("commander-paper-multiplayer");

  await tile.click();
  let summary = page.getByLabel("Deck validation summary");
  await expect(summary).toContainText("No format");
  await page.getByText("Version history", { exact: true }).click();
  await expect(page.locator("#deck-version-history")).toContainText("Change 2 · current");
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  const reportDialog = page.getByRole("dialog", { name: "Validation report", exact: true });
  await expect(reportDialog).toContainText("No format: Commander legality does not apply");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();

  dialog = await openEditor();
  await expect(dialog.getByRole("combobox", { name: "Format", exact: true })).toHaveValue("no-format");
  await dialog.getByRole("combobox", { name: "Format", exact: true }).selectOption("commander-paper-multiplayer");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  confirm = dialog.getByRole("alertdialog");
  await expect(confirm).toContainText("Change format from No format to Commander?");
  await confirm.getByRole("button", { name: "Change format", exact: true }).click();
  await expect(dialog).toBeHidden();

  const restored = (await (await page.request.get(`/api/decks/${original.deckId}`)).json()).document;
  expect(restored.version).toMatchObject({
    revision: 3,
    previousVersionId: changed.version.versionId,
    format: "commander-paper-multiplayer",
  });
  const history = (await (await page.request.get(`/api/decks/${original.deckId}/versions`)).json()).versions;
  expect(history).toHaveLength(3);
  const secondVersion = await page.request.get(`/api/decks/${original.deckId}/versions/${changed.version.versionId}`);
  expect((await secondVersion.json()).document.version.format).toBe("no-format");

  await tile.click();
  summary = page.getByLabel("Deck validation summary");
  await expect(summary).toContainText("Commander");
  // D127: no Bracket label appears until the kit has a result for the deck.
  await page.getByText("Version history", { exact: true }).click();
  await expect(page.locator("#deck-version-history")).toContainText("Change 3 · current");
  await page.getByRole("button", { name: "Validation report", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Validation report", exact: true })).not.toContainText(
    "No format: Commander legality does not apply",
  );
  expect(writes.filter((url) => !url.endsWith("/bracket/refresh"))).toEqual([
    `/api/decks/${original.deckId}/versions`,
    `/api/decks/${original.deckId}/presentation`,
    `/api/decks/${original.deckId}/versions`,
    `/api/decks/${original.deckId}/presentation`,
  ]);
});
