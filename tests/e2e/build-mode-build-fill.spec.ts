import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { DeckDocument, DeckKitBuildResult, DeckKitProposalsResult } from "../../packages/shared/src/index.js";
import { clickBuildSave, saveBuildDraft } from "./deck-actions-helpers.js";

test("build mode build fill builds one deck, applies it, reopens it and undoes it @mobile", async ({
  page,
}, testInfo) => {
  // The deck name fades into the tab bar; a contrast check during the fade reads half-mixed colors.
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const health = await page.request.get("/api/health");
  const { writeToken } = await health.json();
  const headers = { Origin: new URL(health.url()).origin, "x-mtg-tool-write-token": writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `Builder ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document: deck, catalogReview } = (await created.json()) as {
    document: DeckDocument;
    catalogReview: unknown;
  };
  const path = `/api/decks/${deck.deckId}`;
  const entry = {
    entryId: randomUUID(),
    name: "Fixture Art 01",
    board: "commander",
    quantity: 1,
    identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
    printing: { state: "unlocked" },
  };
  const seeded = await page.request.post(`${path}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: deck.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...deck, version: { ...deck.version, entries: [entry] } },
    },
  });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  const savedVersion = async (): Promise<DeckDocument["version"]> =>
    (await (await page.request.get(path)).json()).document.version;
  const before = await savedVersion();
  const oracleId = "40000000-0000-4000-8000-000000000002";
  const result: DeckKitBuildResult = {
    status: "ok",
    takes: [
      {
        id: "A",
        profile: "Balanced",
        status: "provisional",
        open: ["The pool cannot fill every slot.", "Only 1 eligible card has the Badger type printed."],
        cards: [{ name: "Fixture Art 02", quantity: 1, oracleId, owned: 1 }],
        bracket: { requested: 3, status: "unknown", reason: "The list is incomplete." },
        newCards: null,
      },
    ],
    pins: {
      kit: { libSha256: "sha256:kit" },
      cardData: { sha256: "sha256:cards" },
      profile: { id: "commander", version: "1", hash: "sha256:profile" },
    },
  };
  const generatedEntry = {
    ...entry,
    entryId: randomUUID(),
    name: "Fixture Art 02",
    board: "mainboard",
    identity: { state: "known", oracleId },
  };
  const previousFacts = await (await page.request.get(`${path}/versions/${before.versionId}/facts`)).json();
  const facts = [...previousFacts.facts, { ...previousFacts.facts[0], entryId: generatedEntry.entryId }];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${path}/build`, async (route) => {
    await waiting;
    await route.fulfill({ json: { ...result, entries: [...before.entries, generatedEntry], facts } });
  });
  const factRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(`${path}/versions/`) && request.url().endsWith("/facts"))
      factRequests.push(request.url());
  });
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60" />',
    }),
  );
  await page.route("**/api/set-symbols/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" />',
    }),
  );
  await page.goto(`/#decks/${deck.deckId}`);
  await expect.poll(() => factRequests.length).toBe(1);
  await expect(page.locator(".deck-entry-row").first()).toBeVisible();
  let releaseFacts!: () => void;
  const factsWaiting = new Promise<void>((resolve) => {
    releaseFacts = resolve;
  });
  await page.route(`**${path}/versions/*/facts`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await factsWaiting;
    await route.fulfill({ response, json: { ...body, facts } }).catch(() => undefined);
  });
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("button", { name: "Build deck", exact: true }).press("Enter");
  await page.getByLabel("Build pool").selectOption("all");
  const tiles = page.getByRole("radio");
  await expect(tiles).toHaveCount(6);
  await expect(page.getByRole("radio", { name: "Any" })).toBeChecked();
  await page.getByRole("radio", { name: "Any" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "1", exact: true })).toBeChecked();
  await page.getByRole("radio", { name: "3", exact: true }).check();
  await expect(page.getByText("Pool: Every binder · Bracket: 3")).toBeVisible();
  // The open panel never widens the page, at desktop and @mobile widths.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Generate deck" })).toBeHidden();
  await page.getByRole("button", { name: "Build deck", exact: true }).click();
  const submitted = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith(`${path}/build`),
  );
  await page.getByRole("button", { name: "Generate deck" }).click();
  expect((await submitted).postDataJSON()).toEqual({
    versionId: before.versionId,
    pool: { kind: "all" },
    bracket: 3,
  });
  await expect(page.getByRole("button", { name: "Building…" })).toBeVisible();
  expect((await savedVersion()).entries).toEqual(before.entries);
  await expect(page.getByText("Fixture Art 02", { exact: true })).toHaveCount(0);
  release();
  // #1675: a short (provisional) take is an explicit choice, never applied silently.
  await expect(page.getByText(/The build pool could not supply the deck\./)).toBeVisible();
  await expect(page.getByText(/Only 1 eligible card has the Badger type printed\./).first()).toBeVisible();
  expect((await savedVersion()).entries).toEqual(before.entries);
  await page.getByRole("button", { name: "Apply partial deck" }).click();
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Proposed changes" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion()).revision).toBe(before.revision + 1);
  const after = await savedVersion();
  await expect.poll(() => factRequests.length).toBe(2);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(page.getByText("Fixture Art 02", { exact: true }).first()).toBeVisible();
  const row = page.locator(`.deck-entry-row[data-entry-id="${generatedEntry.entryId}"]`);
  await expect(row.locator(".deck-set-icon-wrap, .deck-set-icon-fallback")).toBeVisible();
  const art = row.locator(".deck-entry-thumbnail img");
  await expect(art).toBeVisible();
  const artSource = await art.getAttribute("src");
  // A small window is still scrolled here, and the pinned bar repeats the price and Deck stats.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator(".deck-price-summary")).toHaveCount(1);
  await expect(page.locator(".deck-price-summary")).toHaveText("…");
  await page.getByRole("button", { name: "Deck stats" }).click();
  await expect(page.getByRole("heading", { name: "Mana curve" })).toBeVisible();
  await expect(page.getByText("Updating catalog facts…")).toHaveCount(0);
  await page.keyboard.press("Escape");
  releaseFacts();
  // A firm price replaces the checking chip; no partial or unavailable price leaves a chip (D127).
  await page.waitForFunction(() => {
    const price = document.querySelector(".deck-price-summary");
    return !price || price.textContent !== "…";
  });
  await expect(art).toHaveAttribute("src", artSource!);
  await page.unroute(`**${path}/versions/*/facts`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  expect(after.entries).toEqual([
    ...before.entries,
    expect.objectContaining({
      board: "mainboard",
      identity: { state: "known", oracleId },
      printing: { state: "unlocked" },
    }),
  ]);
  await expect(page.getByRole("button", { name: "Fill deck", exact: true })).toBeVisible();

  const firmReason = "Helps card draw, but not fully.";
  const artPrintingId = "40000000-0000-4000-8000-000000000009";
  const proposals: DeckKitProposalsResult = {
    status: "ok",
    pins: result.pins,
    proposals: [firmReason, null].map((reasonSummary, index) => ({
      id: String(index),
      status: "provisional",
      cut: {
        name: generatedEntry.name,
        quantity: 1,
        ...(index === 0 ? { printingId: artPrintingId } : {}),
      },
      add: {
        name: `Suggested card ${index}`,
        oracleId: null,
        priceUsd: null,
        ...(index === 0 ? { printingId: artPrintingId } : {}),
      },
      target: { label: "draw", before: 3, after: 4, improved: true },
      reasonSummary,
      rationale: ["draw 3 → 4 (floor 11)"],
      provisionalReasons: ["Target review is incomplete."],
    })),
  };
  await page.route(`**${path}/proposals?*`, (route) => route.fulfill({ json: proposals }));
  const swaps = page.getByRole("button", { name: "Suggested swaps", exact: true });
  await swaps.press("Enter");
  const rows = page.locator(".build-proposals li");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator("small")).toHaveText(firmReason);
  await expect(rows.nth(1).locator("small")).toHaveCount(0);
  // #1312 replaced the per-swap Provisional chip with one permanent untested notice.
  await expect(page.getByText("Swaps are untested and may not perform well.")).toBeVisible();
  await expect(page.getByText(/provisional/i)).toHaveCount(0);
  const pictured = rows.nth(0);
  await expect(pictured.locator(".build-proposal-art-label")).toHaveText(["Cut", "Add"]);
  const cutArt = pictured.locator(".build-proposal-art--cut img");
  await expect(cutArt).toHaveAttribute("src", `/api/images/${artPrintingId}/-1/normal`);
  await expect(cutArt).toHaveAttribute("alt", `Cut ${generatedEntry.name}`);
  await expect(cutArt).toHaveAttribute("loading", "lazy");
  const addArt = pictured.locator(".build-proposal-art--add img");
  await expect(addArt).toHaveAttribute("src", `/api/images/${artPrintingId}/-1/normal`);
  await expect(addArt).toHaveAttribute("alt", "Add Suggested card 0");
  await expect(addArt).toHaveAttribute("loading", "lazy");
  await expect(rows.nth(1).locator(".build-proposal-art--cut .build-proposal-art-fallback")).toHaveText(
    generatedEntry.name,
  );
  await expect(rows.nth(1).locator(".build-proposal-art--add .build-proposal-art-fallback")).toHaveText(
    "Suggested card 1",
  );
  await expect(page.getByText(/draw 3 → 4|Target review is incomplete/)).toHaveCount(0);
  await swaps.press("Enter");

  const reopened = await page.context().newPage();
  await reopened.goto(`/#decks/${deck.deckId}`);
  await expect(reopened.getByText("Fixture Art 02", { exact: true }).first()).toBeVisible();
  expect((await savedVersion()).entries).toEqual(after.entries);
  await reopened.close();

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion()).revision).toBe(before.revision + 2);
  expect((await savedVersion()).entries).toEqual(before.entries);

  await page.unroute(`**${path}/build`);
  // Later routes check pool choice and save failures, so their takes are complete and apply directly.
  const complete = {
    ...result,
    takes: [
      { ...result.takes[0], status: "complete" as const, open: ["Only 1 eligible card has the Badger type printed."] },
    ],
  };
  const otherEntry = {
    ...generatedEntry,
    entryId: randomUUID(),
    name: "Fixture Art 03",
    identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000003" },
  };
  const otherFact = { ...facts[1], entryId: otherEntry.entryId };
  const pools: string[] = [];
  await page.route(`**${path}/build`, (route) => {
    const pool = route.request().postDataJSON().pool.kind as string;
    pools.push(pool);
    const chosen = pool === "none" ? generatedEntry : otherEntry;
    const chosenFact = pool === "none" ? facts[1] : otherFact;
    return route.fulfill({ json: { ...complete, entries: [entry, chosen], facts: [facts[0], chosenFact] } });
  });
  await page.getByRole("button", { name: "Build deck", exact: true }).click();
  const bar = page.getByRole("toolbar", { name: "Build controls" });
  const panel = page.locator("form.fill-panel");
  // The panel is in normal flow inside the bar: it grows the bar instead of overlaying what follows.
  const [barBox, panelBox] = [await bar.boundingBox(), await panel.boundingBox()];
  expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(barBox!.y + barBox!.height + 1);
  await page.getByLabel("Build pool").selectOption("none");
  await page.getByRole("button", { name: "Generate deck" }).click();
  await expect(page.locator(".deck-action-notice")).toContainText("Only 1 eligible card has the Badger type printed.");
  await expect(page.getByRole("button", { name: "Apply partial deck" })).toHaveCount(0);
  expect((await savedVersion()).entries).toEqual(before.entries);
  await saveBuildDraft(page);
  await expect
    .poll(async () => (await savedVersion()).entries.some((card) => card.name === "Fixture Art 02"))
    .toBe(true);
  const anyList = (await savedVersion()).entries;
  await page.getByRole("button", { name: "Fill deck", exact: true }).click();
  await page.getByLabel("Build pool").selectOption("all");
  await page.getByRole("button", { name: "Generate deck" }).click();
  await saveBuildDraft(page);
  await expect
    .poll(async () => (await savedVersion()).entries.some((card) => card.name === "Fixture Art 03"))
    .toBe(true);
  expect(pools).toEqual(["none", "all"]);
  expect((await savedVersion()).entries.map((card) => card.name)).toEqual(["Fixture Art 01", "Fixture Art 03"]);
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion()).entries).toEqual(anyList);
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion()).entries).toEqual(before.entries);

  await page.unroute(`**${path}/build`);
  await page.route(`**${path}/build`, (route) =>
    route.fulfill({ status: 422, json: { error: "Unable to resolve: Missing Fixture." } }),
  );
  await page.getByRole("button", { name: "Build deck", exact: true }).click();
  await page.getByRole("button", { name: "Generate deck" }).click();
  await expect(page.getByText("Unable to resolve: Missing Fixture.")).toBeVisible();
  expect((await savedVersion()).entries).toEqual(before.entries);
  await page.unroute(`**${path}/build`);
  await page.route(`**${path}/build`, (route) => route.fulfill({ status: 503, json: { error: "Build failed." } }));
  await page.getByRole("button", { name: "Generate deck" }).click();
  await expect(page.getByText("Build failed.")).toBeVisible();
  expect((await savedVersion()).entries).toEqual(before.entries);
  await page.getByRole("button", { name: "Cancel" }).click();
  expect((await savedVersion()).entries).toEqual(before.entries);

  const current = await (await page.request.get(path)).json();
  const locked = {
    ...entry,
    printing: { state: "printing", printingId: previousFacts.facts[0].art.printingId, finish: { state: "any" } },
  };
  const printingSave = await page.request.post(`${path}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: current.document.version.versionId,
      expectedCatalogReview: current.catalogReview,
      document: { ...current.document, version: { ...current.document.version, entries: [locked] } },
    },
  });
  expect(printingSave.ok(), await printingSave.text()).toBe(true);
  const lockedVersion = (await printingSave.json()).document.version.versionId as string;
  await page.evaluate(() => {
    window.location.hash = "#decks";
  });
  await expect(page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ })).toBeVisible();
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, deck.deckId);
  await expect.poll(() => factRequests.some((url) => url.includes(lockedVersion))).toBe(true);
  await expect(page.locator(".deck-entry-row").getByText("Fixture Art 01", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Build mode", exact: true }).click();

  await page.unroute(`**${path}/build`);
  const missingPrinting = randomUUID();
  const missingFact = { ...facts[1], art: { ...facts[1].art, printingId: missingPrinting } };
  await page.route(`**/api/images/${missingPrinting}/**`, (route) => route.fulfill({ status: 404 }));
  await page.route(`**${path}/build`, (route) =>
    route.fulfill({ json: { ...complete, entries: [entry, generatedEntry], facts: [facts[0], missingFact] } }),
  );
  await page.route(`**${path}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  await page.getByRole("button", { name: "Build deck", exact: true }).click();
  await page.getByRole("button", { name: "Generate deck" }).click();
  await clickBuildSave(page);
  await expect(page.getByText(/Fixture save failure/).first()).toBeVisible();
  // The failed draft is kept: leaving Build mode asks before dropping it.
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Unsaved changes" })).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
});

test("build mode build fill sets an amount for new cards from a binder pool", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const health = await page.request.get("/api/health");
  const { writeToken } = await health.json();
  const headers = { Origin: new URL(health.url()).origin, "x-mtg-tool-write-token": writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `New cards ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document: deck, catalogReview } = (await created.json()) as {
    document: DeckDocument;
    catalogReview: unknown;
  };
  const path = `/api/decks/${deck.deckId}`;
  const entry = {
    entryId: randomUUID(),
    name: "Fixture Art 01",
    board: "commander",
    quantity: 1,
    identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
    printing: { state: "unlocked" },
  };
  const seeded = await page.request.post(`${path}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: deck.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...deck, version: { ...deck.version, entries: [entry] } },
    },
  });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  const before = (await (await page.request.get(path)).json()).document.version;
  const oracleId = "40000000-0000-4000-8000-000000000002";
  const generatedEntry = {
    ...entry,
    entryId: randomUUID(),
    name: "Fixture Art 02",
    board: "mainboard",
    quantity: 2,
    identity: { state: "known", oracleId },
  };
  const previousFacts = await (await page.request.get(`${path}/versions/${before.versionId}/facts`)).json();
  const facts = [...previousFacts.facts, { ...previousFacts.facts[0], entryId: generatedEntry.entryId }];
  await page.route(`**${path}/build`, (route) =>
    route.fulfill({
      json: {
        status: "ok",
        takes: [
          {
            id: "A",
            profile: "Balanced",
            status: "complete",
            open: [],
            cards: [{ name: "Fixture Art 02", quantity: 2, oracleId, owned: 0 }],
            bracket: { requested: null, status: "unknown", reason: null },
            newCards: { cards: [{ name: "Fixture Art 02", quantity: 2, priceUsd: 2.5 }], totalUsd: 5 },
          },
        ],
        pins: {
          kit: { libSha256: "sha256:kit" },
          cardData: { sha256: "sha256:cards" },
          profile: { id: "commander", version: "1", hash: "sha256:profile" },
        },
        entries: [entry, generatedEntry],
        facts,
      },
    }),
  );
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60" />',
    }),
  );
  await page.route("**/api/set-symbols/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" />',
    }),
  );
  await page.goto(`/#decks/${deck.deckId}`);
  await expect(page.locator(".deck-entry-row").first()).toBeVisible();
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("button", { name: "Build deck", exact: true }).click();
  const amount = page.getByLabel("Spend on new cards ($)");
  await expect(amount).toHaveCount(0);
  await page.getByLabel("Build pool").selectOption("all");
  await expect(amount).toBeVisible();
  await expect(amount).toHaveValue("");
  await amount.fill("5");
  await expect(page.getByText("Pool: Every binder · Bracket: Any · New cards: up to $5")).toBeVisible();
  await page.getByLabel("Build pool").selectOption("none");
  await expect(amount).toHaveCount(0);
  await page.getByLabel("Build pool").selectOption("all");
  await expect(amount).toHaveValue("");
  await amount.fill("5");
  const submitted = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith(`${path}/build`),
  );
  await page.getByRole("button", { name: "Generate deck" }).click();
  expect((await submitted).postDataJSON()).toEqual({
    versionId: before.versionId,
    pool: { kind: "all" },
    newCardsBudget: 5,
  });
  await expect(page.locator('form.fill-panel p[role="status"]')).toHaveText(
    "Deck generated. 2 new cards to buy, about $5.00.",
  );
  await expect(page.locator(".fill-panel__new-cards li")).toHaveText("Fixture Art 02 × 2 — $2.50 each");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("button", { name: "Generate deck" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Fill deck", exact: true })).toBeFocused();
  await expect(page.locator(`.deck-entry-row[data-entry-id="${generatedEntry.entryId}"]`)).toBeVisible();
});
