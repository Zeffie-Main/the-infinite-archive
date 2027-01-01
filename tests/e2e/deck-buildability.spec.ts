import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { activateQuantity, openDeckRows, openEditableList } from "./deck-actions-helpers.js";

async function authoredDeck(page: Page) {
  const fixture = await (await page.request.get("/test-control/fixture")).json();
  const health = await (await page.request.get("/api/health")).json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken,
  };
  for (const [collectionId, csv] of [
    [fixture.ids.alpha, fixture.csvFive],
    [fixture.ids.bravo, fixture.csvTwo],
  ]) {
    const preview = await page.request.post("/api/collection/named/import/preview", {
      headers,
      data: { csv, destination: { kind: "existing", collectionId } },
    });
    expect(preview.ok(), await preview.text()).toBeTruthy();
    const review = await preview.json();
    const apply = await page.request.post("/api/collection/named/import/apply", {
      headers,
      data: {
        csv,
        destination: review.destination,
        contentSha256: review.preview.contentSha256,
        sourceContentSha256: review.preview.sourceContentSha256,
        destinationReviewFingerprint: review.destinationReviewFingerprint,
        expectedActiveSnapshotId: review.expectedActiveSnapshotId,
        expectedCatalogReview: review.expectedCatalogReview,
        acknowledgeWarnings: true,
      },
    });
    expect(apply.ok(), await apply.text()).toBeTruthy();
  }
  const collection = await (
    await page.request.get(`/api/collection/named/collections/${fixture.ids.alpha}?limit=1`)
  ).json();
  const directory = await (await page.request.get("/api/decks")).json();
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: "Authored collection mode deck", expectedCatalogReview: directory.catalogReview },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const saved = await created.json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: [
        {
          entryId: randomUUID(),
          name: fixture.cardName,
          board: "mainboard",
          quantity: 7,
          identity: { state: "known", oracleId: collection.items[0].oracleId },
          printing: { state: "printing", printingId: fixture.printingId, finish: { state: "exact", value: "foil" } },
        },
      ],
    },
  };
  const revised = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: { document, expectedActiveVersionId: document.version.versionId, expectedCatalogReview: saved.catalogReview },
  });
  expect(revised.ok(), await revised.text()).toBeTruthy();
  const current = (await revised.json()).document;
  // UI-only collection checks use an unregistered copy-owned status; real writes
  // run in the registered-deck lane against its authored production store.
  await page.route(`**/api/decks/${current.deckId}/registered`, (route) =>
    route.fulfill({ json: { state: "available", registration: null } }),
  );
  await page.goto(`/#decks/${current.deckId}`);
  const toggle = page.getByRole("button", { name: "Collection", exact: true });
  await expect(toggle).toBeVisible();
  return { fixture, current, toggle };
}

async function appendPlainsRequirement(page: Page, deckId: string, quantity: number) {
  // The small catalog has no basic land. Project its comparison row below, while
  // saving a real four-copy deck requirement through the guarded fixture API.
  const health = await (await page.request.get("/api/health")).json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken,
  };
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: [
        ...saved.document.version.entries,
        {
          entryId: randomUUID(),
          board: "mainboard",
          quantity,
          name: "Plains",
          identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
          printing: { state: "unlocked" },
        },
      ],
    },
  };
  const appended = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers,
    data: {
      document,
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(appended.ok(), await appended.text()).toBe(true);
  return (await appended.json()).document;
}

async function mockCollectionModeAvailability(
  page: Page,
  fixture: Record<string, any>,
  current: Record<string, any>,
  beforeReply?: (options: Record<string, any>) => Promise<void>,
) {
  const overview = await (await page.request.get("/api/collection/named/collections")).json();
  const ids = [fixture.ids.alpha, fixture.ids.bravo] as string[];
  const sourceHeads = overview.collections
    .filter((collection: Record<string, any>) => ids.includes(collection.collectionId))
    .map((collection: Record<string, any>) => ({
      collectionId: collection.collectionId,
      activeSnapshotId: collection.activeSnapshotId,
    }));
  const entry = current.version.entries[0];
  const candidates = [
    {
      id: fixture.ids.alpha,
      snapshotId: sourceHeads.find((head: Record<string, any>) => head.collectionId === fixture.ids.alpha)
        ?.activeSnapshotId,
      name: "Alpha",
      quantity: 5,
      printingId: fixture.printingId,
      finish: "foil",
    },
    {
      id: fixture.ids.bravo,
      snapshotId: sourceHeads.find((head: Record<string, any>) => head.collectionId === fixture.ids.bravo)
        ?.activeSnapshotId,
      name: "Bravo",
      quantity: 2,
      printingId: fixture.englishPrintingId,
      finish: "nonfoil",
    },
  ].map((pool) => {
    const lotId = randomUUID();
    return {
      lot: {
        lotId,
        collectionId: pool.id,
        snapshotId: pool.snapshotId,
        poolKey: `binder:${pool.id}:lot:${lotId}`,
        origin: { collectionId: pool.id, snapshotId: pool.snapshotId },
        oracleId: entry.identity.oracleId,
        printingId: pool.printingId,
        finish: pool.finish,
        language: "en",
        setCode: "a25",
        collectorNumber: "160",
        quantity: pool.quantity,
        freeQuantity: { state: "known", value: pool.quantity },
        proxy: { state: "known", value: false },
      },
      collectionName: pool.name,
      locationKind: "binder",
      state: "eligible",
      reasons: [],
      matchedQuantity: pool.quantity,
    };
  });
  await page.route("**/api/physical/locations", (route) =>
    route.fulfill({
      json: {
        state: "available",
        sourceHeads,
        ownedQuantity: 7,
        binderQuantity: 7,
        registeredQuantity: 0,
        locations: [
          {
            kind: "binder",
            id: fixture.ids.alpha,
            displayName: "Alpha",
            quantity: 5,
            activeSnapshotId: candidates[0]!.lot.snapshotId,
          },
          {
            kind: "binder",
            id: fixture.ids.bravo,
            displayName: "Bravo",
            quantity: 2,
            activeSnapshotId: candidates[1]!.lot.snapshotId,
          },
        ],
      },
    }),
  );
  await page.route(`**/api/decks/${current.deckId}/versions/*/buildability?*`, async (route) => {
    const requested = JSON.parse(new URL(route.request().url()).searchParams.get("options")!);
    const response = await route.fetch();
    const body = await response.json();
    const patch = (comparison: Record<string, any>) => {
      if (comparison.state !== "compared") return;
      comparison.sourceHeads = sourceHeads;
      const passCandidates = comparison.options.useSpecifiedVersions ? [candidates[0]!] : candidates;
      comparison.rows = comparison.rows.map((row: Record<string, any>) => {
        const requiredEntry = current.version.entries.find(
          (entry: Record<string, any>) => entry.entryId === row.entryId,
        );
        if (requiredEntry?.name === "Plains")
          return {
            ...row,
            state: comparison.options.includeBasicLands ? "shortage" : "excluded",
            requiredQuantity: comparison.options.includeBasicLands ? requiredEntry.quantity : 0,
            matchedQuantity: 0,
            missingQuantity: comparison.options.includeBasicLands ? requiredEntry.quantity : 0,
            reasons: comparison.options.includeBasicLands ? ["insufficient-copies"] : ["basic-land-excluded"],
            candidates: [],
          };
        if (row.state === "unknown" || row.state === "excluded") return row;
        const matchedQuantity = Math.min(
          row.requiredQuantity,
          passCandidates.reduce((sum: number, candidate: Record<string, any>) => sum + candidate.matchedQuantity, 0),
        );
        return {
          ...row,
          state: matchedQuantity === row.requiredQuantity ? "matched" : "shortage",
          matchedQuantity,
          missingQuantity: row.requiredQuantity - matchedQuantity,
          reasons: matchedQuantity === row.requiredQuantity ? [] : ["insufficient-copies"],
          candidates: passCandidates,
        };
      });
      comparison.requiredQuantity = comparison.rows.reduce(
        (sum: number, row: Record<string, any>) => sum + row.requiredQuantity,
        0,
      );
      comparison.matchedQuantity = comparison.rows.reduce(
        (sum: number, row: Record<string, any>) => sum + row.matchedQuantity,
        0,
      );
      comparison.missingQuantity = comparison.requiredQuantity - comparison.matchedQuantity;
      comparison.unknownQuantity = comparison.rows.reduce(
        (sum: number, row: Record<string, any>) => sum + (row.state === "unknown" ? row.requiredQuantity : 0),
        0,
      );
    };
    if (Array.isArray(body)) body.forEach(patch);
    else patch(body);
    await beforeReply?.(requested);
    await route.fulfill({ response, json: body });
  });
}

test("collection panel: defaults, option requests, keyboard access and narrow layout @mobile", async ({
  page,
}, info) => {
  const { fixture, current, toggle } = await authoredDeck(page);
  await mockCollectionModeAvailability(page, fixture, current);
  await openEditableList(page);
  const requests: Record<string, any>[] = [];
  const searchCollectionOnly: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/api/cards/search")) {
      searchCollectionOnly.push(url.searchParams.get("collectionOnly") ?? "0");
    }
    if (url.pathname.includes("/buildability")) {
      const raw = url.searchParams.get("options");
      if (raw) {
        try {
          requests.push(JSON.parse(raw));
        } catch {
          // Ignore malformed or unrelated query values; assertions below fail without a valid options request.
        }
      }
    }
  });

  await expect(page.getByRole("button", { name: "Collection", exact: true })).toHaveCount(1);
  const collectionOnly = page.getByRole("button", { name: "Search only cards in my collection", exact: true });
  await expect(collectionOnly).toHaveAttribute("aria-pressed", "false");
  await expect(collectionOnly).toContainText("Collection only");
  await toggle.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("region", { name: "Collection mode", exact: true });
  await expect(panel.getByRole("heading", { name: /^In collection \(/ })).toBeVisible();
  const option = (name: string) => panel.getByRole("switch", { name, exact: true });
  const settled = () => expect(panel.getByRole("status")).toHaveText(/^\d+ of \d+ copies available$/);
  await expect(option("Mainboard")).toBeChecked();
  await expect(option("Mainboard")).toBeDisabled();
  await expect(panel.getByText(/Sideboard|Maybeboard/u)).toHaveCount(0);
  await expect(option("Basic lands")).toBeChecked();
  await expect(option("Use specified versions")).not.toBeChecked();
  await expect(option("Look in other decks")).not.toBeChecked();
  await expect(option("Allow proxies")).not.toBeChecked();
  // The search-only filter moved to the add-card bar; the Collection box no longer owns it.
  await expect(option("Search only cards in my collection")).toHaveCount(0);
  // Waiting for the answer is silent: no loading words anywhere in the panel.
  await expect(panel.getByText(/Checking|Waiting|Loading/u)).toHaveCount(0);

  await expect.poll(() => requests.at(-1)?.boards).toEqual(["commander", "companion", "mainboard"]);
  await expect.poll(() => requests.at(-1)?.includeBasicLands).toBe(true);
  await expect.poll(() => requests.at(-1)?.useSpecifiedVersions).toBe(false);
  await settled();
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const searchBounds = await search.boundingBox();
    const collectionOnlyBounds = await collectionOnly.boundingBox();
    // The switch stays within the input's column at both widths.
    expect(collectionOnlyBounds!.x).toBeGreaterThanOrEqual(searchBounds!.x);
    expect(collectionOnlyBounds!.x + collectionOnlyBounds!.width).toBeLessThanOrEqual(
      searchBounds!.x + searchBounds!.width,
    );
    const searchBottom = searchBounds!.y + searchBounds!.height;
    if (width === 390) {
      // The phone layout puts the switch below the input so the input stays clickable (#1459).
      expect(collectionOnlyBounds!.y).toBeGreaterThanOrEqual(searchBottom);
      await search.click();
      await expect(search).toBeFocused();
    } else {
      expect(collectionOnlyBounds!.y).toBeGreaterThanOrEqual(searchBounds!.y);
      expect(collectionOnlyBounds!.y + collectionOnlyBounds!.height).toBeLessThanOrEqual(searchBottom);
      // The input reserves the inset switch's width so typed text clears it.
      const paddingRight = await search.evaluate((element) =>
        Number.parseFloat(getComputedStyle(element).paddingRight),
      );
      expect(paddingRight).toBeGreaterThanOrEqual(collectionOnlyBounds!.width);
    }
    expect(searchBounds!.width).toBeGreaterThanOrEqual(150);
    await search.fill(fixture.cardName);
    const results = page.locator(".deck-construction-results");
    await expect(results.locator("button").first()).toBeVisible();
    const resultsBounds = await results.boundingBox();
    expect(resultsBounds!.width).toBeGreaterThanOrEqual(150);
    expect(Math.abs(resultsBounds!.width - searchBounds!.width)).toBeLessThanOrEqual(1);
    await search.fill("");
    expect((await new AxeBuilder({ page }).include(".deck-construction-search-field").analyze()).violations).toEqual(
      [],
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`collection-panel-${width}.png`), fullPage: true });
  }
  // Tab moves from the input to the switch.
  await search.focus();
  await page.keyboard.press("Tab");
  await expect(collectionOnly).toBeFocused();
  await option("Basic lands").click();
  await expect.poll(() => requests.at(-1)?.includeBasicLands).toBe(false);
  await settled();
  await option("Use specified versions").click();
  await expect.poll(() => requests.at(-1)?.useSpecifiedVersions).toBe(true);
  await settled();
  await option("Look in other decks").click();
  await expect.poll(() => requests.at(-1)?.lookInOtherDecks).toBe(true);
  await settled();
  await option("Allow proxies").click();
  await expect.poll(() => requests.at(-1)?.allowProxies).toBe(true);
  await settled();
  await collectionOnly.focus();
  await page.keyboard.press("Space");
  await expect(collectionOnly).toHaveAttribute("aria-pressed", "true");
  await search.fill(fixture.cardName);
  await expect.poll(() => searchCollectionOnly.at(-1)).toBe("1");
  await search.fill("");
  await collectionOnly.focus();
  await page.keyboard.press("Space");
  await expect(collectionOnly).toHaveAttribute("aria-pressed", "false");
  await search.fill(fixture.cardName);
  await expect.poll(() => searchCollectionOnly.at(-1)).toBe("0");
  await search.fill("");

  await option("Basic lands").focus();
  await expect(option("Basic lands")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(option("Basic lands")).toBeChecked();
  await expect.poll(() => requests.at(-1)?.includeBasicLands).toBe(true);
  await settled();
  expect((await new AxeBuilder({ page }).include('[aria-label="Collection mode"]').analyze()).violations).toEqual([]);
});

test("collection panel: basic land quantities change the required and available totals", async ({ page }) => {
  const { fixture, current, toggle } = await authoredDeck(page);
  const updated = await appendPlainsRequirement(page, current.deckId, 4);
  await page.goto(`/#decks/${current.deckId}`);
  await page.reload();
  await mockCollectionModeAvailability(page, fixture, updated);
  await toggle.click();

  const panel = page.getByRole("region", { name: "Collection mode", exact: true });
  await expect(panel.getByRole("heading", { name: "In collection (7/11)" })).toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "copies available" })).toHaveText(
    "7 of 11 copies available",
  );
  const basicRow = page
    .locator(".deck-entry-row")
    .filter({ has: page.getByRole("button", { name: "Plains: Not in collection, 0 of 4", exact: true }) });
  await expect(basicRow.getByLabel("Quantity 4", { exact: true })).toBeVisible();
  await panel.getByRole("switch", { name: "Basic lands", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "In collection (7/7)" })).toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "copies available" })).toHaveText("7 of 7 copies available");
  await expect(page.getByRole("button", { name: "Plains: Not considered, 0 of 4", exact: true })).toBeVisible();
});

test("collection panel: specified versions remove the other-printing fallback", async ({ page }) => {
  const { fixture, current, toggle } = await authoredDeck(page);
  await mockCollectionModeAvailability(page, fixture, current);
  await toggle.click();
  const panel = page.getByRole("region", { name: "Collection mode", exact: true });
  const pill = page.locator('section[aria-label="Mainboard"] .deck-entry-row').locator(".deck-collection-pill");
  await expect(pill).toHaveAccessibleName(/other printing/);
  await panel.getByRole("switch", { name: "Use specified versions", exact: true }).click();
  await expect(pill).not.toHaveAccessibleName(/other printing/);
  await expect(pill).toHaveAccessibleName(/Alpha/);
});

test("collection panel: a delayed comparison cannot replace results for changed options", async ({ page }) => {
  const { fixture, current, toggle } = await authoredDeck(page);
  let releaseFirst!: () => void;
  let notifyFirstStarted!: () => void;
  let heldFirst = false;
  const held = new Promise<void>((resolve) => (releaseFirst = resolve));
  const firstStarted = new Promise<void>((resolve) => (notifyFirstStarted = resolve));
  // Hold the prepared response, after its upstream read completes. Delaying a
  // fallback instead leaves an aborted upstream request running into the next test.
  await mockCollectionModeAvailability(page, fixture, current, async (options) => {
    if (!heldFirst && !options.useSpecifiedVersions) {
      heldFirst = true;
      notifyFirstStarted();
      await held;
    }
  });

  const panel = page.getByRole("region", { name: "Collection mode", exact: true });
  await toggle.click();
  await firstStarted;
  await expect(panel).toBeVisible();
  const measure = async () => ({
    panel: (await panel.boundingBox())!,
    register: (await panel.locator(".primary-button").boundingBox())!,
  });
  const checking = await measure();
  await panel.getByRole("switch", { name: "Use specified versions", exact: true }).click();
  releaseFirst();
  // The held response belongs to the old options and must not replace the new answer.
  await expect(panel.getByRole("heading", { name: "In collection (5/7)" })).toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "copies available" })).toHaveText("5 of 7 copies available");
  // The status line keeps its own row, so the panel and Register button do not jump (#755).
  const done = await measure();
  expect(Math.abs(done.panel.height - checking.panel.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(done.register.y - checking.register.y)).toBeLessThanOrEqual(0.5);
  await page.unrouteAll({ behavior: "wait" });
});

test("collection mode: one automatic status per deck row and edits survive toggling @mobile", async ({
  page,
}, info) => {
  const { fixture, current, toggle } = await authoredDeck(page);
  await mockCollectionModeAvailability(page, fixture, current);
  await openEditableList(page);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
  await expect(row).toHaveCount(1);
  const pill = row.getByRole("button", { name: new RegExp(`${fixture.cardName}: In collection`) });
  await expect(pill).toBeVisible();
  await expect(pill).not.toContainText("In collection");
  await expect(pill).toHaveAccessibleName(new RegExp(`${fixture.cardName}: In collection, 7 of 7`));
  await expect(pill).toHaveAccessibleName(/Alpha.*Bravo|Bravo.*Alpha/);
  await expect(pill).toHaveAccessibleName(/other printing/);
  const summary = page.locator('.deck-collection-panel [role="status"]');
  await expect(summary).toHaveText("7 of 7 copies available");
  const register = page.getByRole("button", { name: "Register deck", exact: true });
  await expect(register).toBeEnabled();
  await expect(row.getByRole("button", { name: `Increase ${fixture.cardName} quantity` })).toHaveCount(0);

  let reachedPill = false;
  // Reachability is the point; the Build bar's own buttons (Select, Shortcuts) sit in front of the cards.
  for (let index = 0; index < 40; index++) {
    await page.keyboard.press("Tab");
    if (await pill.evaluate((element) => element === document.activeElement)) {
      reachedPill = true;
      break;
    }
  }
  expect(reachedPill).toBe(true);
  await expect(pill).toHaveCSS("outline-style", "solid");
  // Columns hides the name text; measure the full-width List row, then edit in Columns.
  await openDeckRows(page);
  for (const width of info.project.name.includes("mobile") ? [320, 390] : [1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width <= 390) {
      const pillBounds = await pill.boundingBox();
      const nameBounds = await row.locator(".deck-entry-summary .deck-entry-name").boundingBox();
      expect(pillBounds).not.toBeNull();
      expect(pillBounds!.width).toBeGreaterThanOrEqual(44);
      expect(pillBounds!.height).toBeLessThan(100);
      expect(nameBounds).not.toBeNull();
      expect(nameBounds!.width).toBeGreaterThanOrEqual(70);
    }
    await page.screenshot({ path: info.outputPath(`collection-mode-${width}.png`), fullPage: true });
  }

  await openEditableList(page);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await activateQuantity(row.getByRole("button", { name: `Edit ${fixture.cardName} quantity`, exact: true }));
  const quantity = row.getByRole("textbox", { name: `Edit ${fixture.cardName} quantity`, exact: true });
  await quantity.fill("8");
  await quantity.press("Enter");
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/decks/${current.deckId}`)).json()).document.version.entries[0].quantity,
    )
    .toBe(8);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const partial = row.getByRole("button", { name: new RegExp(`${fixture.cardName}: Partly in collection, 7 of 8`) });
  await expect(partial).toBeVisible();
  await expect(summary).toHaveText("7 of 8 copies available");
  await expect(register).toBeEnabled();
  await expect(row.getByRole("button", { name: `Increase ${fixture.cardName} quantity` })).toHaveCount(0);

  let releaseSave!: () => void;
  let notifySave!: () => void;
  const heldSave = new Promise<void>((resolve) => (releaseSave = resolve));
  const saveStarted = new Promise<void>((resolve) => (notifySave = resolve));
  await page.route(`**/api/decks/${current.deckId}/versions`, async (route) => {
    if (route.request().method() === "POST") {
      notifySave();
      await heldSave;
    }
    await route.fallback();
  });
  await toggle.click();
  await activateQuantity(row.getByRole("button", { name: `Edit ${fixture.cardName} quantity`, exact: true }));
  const pendingQuantity = row.getByRole("textbox", { name: `Edit ${fixture.cardName} quantity`, exact: true });
  await pendingQuantity.fill("9");
  await pendingQuantity.press("Enter");
  try {
    await saveStarted;
    await toggle.click();
    await expect(page.getByText(/^Waiting for deck changes to save/u)).toHaveCount(0);
    await expect(register).toBeDisabled();
    await toggle.click();
    await expect(row.getByRole("button", { name: `Edit ${fixture.cardName} quantity`, exact: true })).toHaveText("9");
  } finally {
    releaseSave();
  }
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/decks/${current.deckId}`)).json()).document.version.entries[0].quantity,
    )
    .toBe(9);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  await page.unroute(`**/api/decks/${current.deckId}/versions`);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(
    row.getByRole("button", { name: new RegExp(`${fixture.cardName}: Partly in collection, 7 of 9`) }),
  ).toBeVisible();
  await expect(summary).toHaveText("7 of 9 copies available");
  await expect(register).toBeEnabled();

  // The tab deck name fades in; reduced motion turns transitions off so axe never samples it mid-fade (#1445).
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await new AxeBuilder({ page }).include(".deck-content").analyze()).violations).toEqual([]);
  await page.unrouteAll({ behavior: "wait" });
});

test("collection mode: loading is neutral, failures keep registration disabled, Retry recovers", async ({ page }) => {
  const { fixture, current } = await authoredDeck(page);
  await mockCollectionModeAvailability(page, fixture, current);
  let fail = true,
    release!: () => void,
    notifyStarted!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  await page.route("**/buildability?*", async (route) => {
    if (fail) {
      notifyStarted();
      await held;
      return route.fulfill({ status: 503, json: { error: "Authored collection comparison outage" } });
    }
    await route.fallback();
  });

  const toggle = page.getByRole("button", { name: "Collection", exact: true });
  await toggle.click();
  await started;
  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
  await expect(row.getByRole("button", { name: `${fixture.cardName}: Checking collection` })).toBeVisible();
  await expect(page.getByRole("button", { name: "Register deck", exact: true })).toBeDisabled();
  release();
  const alert = page.getByRole("alert").filter({ hasText: "Authored collection comparison outage" });
  await expect(alert).toContainText("Authored collection comparison outage");
  await expect(row.getByRole("button", { name: `${fixture.cardName}: Collection unavailable` })).toBeVisible();
  await expect(page.getByRole("button", { name: "Register deck", exact: true })).toBeDisabled();

  fail = false;
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator('.deck-collection-panel [role="status"]')).toHaveText("7 of 7 copies available");
  await expect(page.getByRole("button", { name: "Register deck", exact: true })).toBeEnabled();
});

test("collection mode: unmatched commander stays visible as not in collection", async ({ page }) => {
  const { fixture, current } = await authoredDeck(page);
  await mockCollectionModeAvailability(page, fixture, current);
  const health = await (await page.request.get("/api/health")).json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken,
  };
  const saved = await (await page.request.get(`/api/decks/${current.deckId}`)).json();
  const unresolvedName = `Authored unresolved commander ${randomUUID().slice(0, 6)}`;
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: [
        ...saved.document.version.entries,
        {
          entryId: randomUUID(),
          board: "commander",
          quantity: 1,
          name: unresolvedName,
          identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
          printing: { state: "unlocked" },
        },
      ],
    },
  };
  const appended = await page.request.post(`/api/decks/${current.deckId}/versions`, {
    headers,
    data: {
      document,
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(appended.ok(), await appended.text()).toBe(true);
  await page.goto(`/#decks/${current.deckId}`);
  await page.reload();

  const toggle = page.getByRole("button", { name: "Collection", exact: true });
  await toggle.click();
  const commander = page.locator('section[aria-label="Commander"] .deck-entry-row');
  await expect(commander).toHaveCount(1);
  await expect(commander.getByRole("button", { name: `${unresolvedName}: Not in collection` })).toBeVisible();
  await expect(page.locator('.deck-collection-panel [role="status"]')).toHaveText("7 of 8 copies available");
  await expect(page.getByRole("button", { name: "Register deck", exact: true })).toBeEnabled();
});
