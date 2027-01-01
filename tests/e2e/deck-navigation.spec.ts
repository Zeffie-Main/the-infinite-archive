import { expect, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";
import { openDeckAction, openDeckRows } from "./deck-actions-helpers.js";

function requestGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("deck navigation paints cached decks while stale reads are abandoned", async ({ page }, testInfo) => {
  const health = await (await page.request.get("/api/health")).json();
  const ids: string[] = [];
  const titles: string[] = [];
  for (const suffix of ["A", "B", "C"]) {
    const title = `Cache ${testInfo.project.name} ${Date.now()} ${suffix}`;
    const response = await page.request.post("/api/decks", {
      headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
      data: { title },
    });
    expect(response.ok()).toBe(true);
    ids.push((await response.json()).document.deckId);
    titles.push(title);
  }
  await page.goto(`/#decks/${ids[0]}`);
  for (const id of ids) {
    await page.evaluate((target) => {
      window.location.hash = `#decks/${target}`;
    }, id);
    await expect(page.locator(".deck-content")).toBeVisible();
    await expect(await openDeckAction(page, "Delete")).toBeVisible();
    await page.keyboard.press("Escape");
  }
  const original = await (await page.request.get(`/api/decks/${ids[0]}`)).json();
  const updatedTitle = `${titles[0]} updated`;
  const update = await page.request.post(`/api/decks/${ids[0]}/versions`, {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: {
      document: { ...original.document, version: { ...original.document.version, title: updatedTitle } },
      expectedActiveVersionId: original.document.version.versionId,
      expectedCatalogReview: original.catalogReview,
    },
  });
  expect(update.ok(), await update.text()).toBe(true);
  const gate = requestGate();
  let intercepted = false;
  await page.route(`**/api/decks/${ids[0]}`, async (route) => {
    intercepted = true;
    const response = await route.fetch();
    await gate.promise;
    await route.fulfill({ response }).catch(() => undefined);
  });
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, ids[0]);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect.poll(() => intercepted).toBe(true);
  await expect(page.locator("#decks-title")).toHaveText(titles[0]!);
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, ids[1]);
  await expect(page.locator(".deck-content")).toBeVisible();
  gate.release();
  await expect(page).toHaveURL(new RegExp(ids[1]!));
  await expect(page.locator(".deck-content")).toBeVisible();
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, ids[0]);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.locator("#decks-title")).toHaveText(updatedTitle);
});

test("Decks navigation keeps loaded surfaces visible during delayed refreshes and ignores abandoned reads", async ({
  page,
}, testInfo) => {
  const health = await (await page.request.get("/api/health")).json();
  const prefix = `navigation-${testInfo.project.name}-${Date.now().toString(36)}`;
  const decks: { deckId: string; title: string }[] = [];
  for (const suffix of ["A", "B"]) {
    const title = `${prefix}-${suffix}`;
    const response = await page.request.post("/api/decks", {
      headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
      data: { title },
    });
    expect(response.ok()).toBe(true);
    decks.push({ deckId: (await response.json()).document.deckId, title });
  }
  const [first, second] = decks as [(typeof decks)[number], (typeof decks)[number]];
  const secondaryReads: string[] = [];
  await page.route(`**/api/decks/${first.deckId}/{validation,bracket,registered}*`, async (route) => {
    if (route.request().method() === "GET") secondaryReads.push(new URL(route.request().url()).pathname);
    await route.continue();
  });
  const gates = new Map<string, ReturnType<typeof requestGate>>();
  const reads = new Map<string, number>();
  await page.route(/\/api\/decks(?:\/[^/?]+(?:\/versions)?)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    reads.set(path, (reads.get(path) ?? 0) + 1);
    const gate = gates.get(path);
    if (!gate) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    await gate.promise;
    await route.fulfill({ response });
  });

  await page.goto("/#decks");
  const library = page.locator(".deck-library");
  await expect(library).toBeVisible();
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill(prefix);
  await expect(page.locator(".deck-tile")).toHaveCount(2);

  const initialRead = requestGate();
  gates.set(`/api/decks/${first.deckId}`, initialRead);
  await page.getByRole("button", { name: `${first.title} Commander deck Commander not set`, exact: true }).click();
  await expect(page.getByRole("heading", { name: first.title, exact: true })).toBeVisible();
  await expect(page.getByText("Loading deck…", { exact: true })).toBeVisible();
  await expect(library).toHaveCount(0);
  await expect(page.locator(".deck-content")).toHaveCount(0);
  initialRead.release();
  gates.delete(`/api/decks/${first.deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect.poll(() => secondaryReads).toContain(`/api/decks/${first.deckId}/registered`);

  // Back restores the filtered library immediately, before the refresh returns.
  const directoryRead = requestGate();
  const directoryReadsBefore = reads.get("/api/decks") ?? 0;
  gates.set("/api/decks", directoryRead);
  await page.goBack();
  await expect(library).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search", exact: true })).toHaveValue(prefix);
  await expect(page.locator(".deck-tile")).toHaveCount(2);
  await expect(page.getByText("Loading saved decks…", { exact: true })).toHaveCount(0);
  await expect.poll(() => reads.get("/api/decks")).toBe(directoryReadsBefore + 1);
  const libraryNode = await library.elementHandle();
  directoryRead.release();
  gates.delete("/api/decks");
  await expect.poll(() => libraryNode!.evaluate((node) => node.isConnected)).toBe(true);

  // Reopening the retained deck paints its cards while the current version is read.
  const refreshRead = requestGate();
  const firstReadsBefore = reads.get(`/api/decks/${first.deckId}`) ?? 0;
  gates.set(`/api/decks/${first.deckId}`, refreshRead);
  secondaryReads.length = 0;
  await page.goForward();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByText("Loading deck…", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Loading saved decks…", { exact: true })).toHaveCount(0);
  await expect.poll(() => reads.get(`/api/decks/${first.deckId}`)).toBe(firstReadsBefore + 1);
  expect(reads.get("/api/decks")).toBe(directoryReadsBefore + 1);
  expect(secondaryReads).toEqual([]);
  const workspaceNode = await page.locator(".deck-content").elementHandle();
  await page.screenshot({ path: testInfo.outputPath("retained-deck-refresh.png") });
  refreshRead.release();
  gates.delete(`/api/decks/${first.deckId}`);
  await expect(await openDeckAction(page, "Delete")).toBeVisible();
  await expect.poll(() => secondaryReads).toContain(`/api/decks/${first.deckId}/registered`);
  expect(await workspaceNode!.evaluate((node) => node.isConnected)).toBe(true);

  // A delayed read from the first deck cannot overwrite a newly opened deck.
  await page.goBack();
  const abandonedRead = requestGate();
  const priorFirstReads = reads.get(`/api/decks/${first.deckId}`) ?? 0;
  gates.set(`/api/decks/${first.deckId}`, abandonedRead);
  await page.goForward();
  await expect.poll(() => reads.get(`/api/decks/${first.deckId}`)).toBe(priorFirstReads + 1);
  const secondRead = requestGate();
  gates.set(`/api/decks/${second.deckId}`, secondRead);
  await page.evaluate((id) => {
    window.location.hash = `decks/${id}`;
  }, second.deckId);
  await expect(page.getByRole("heading", { name: second.title, exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toHaveCount(0);
  await expect(page.getByText("Loading deck…", { exact: true })).toBeVisible();
  secondRead.release();
  gates.delete(`/api/decks/${second.deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  abandonedRead.release();
  gates.delete(`/api/decks/${first.deckId}`);
  await expect(page.getByRole("heading", { name: second.title, exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByRole("heading", { name: first.title, exact: true })).toHaveCount(0);
});

test("Decks navigation preserves cached content on refresh failure and offers retry for an unavailable deck", async ({
  page,
}, testInfo) => {
  const health = await (await page.request.get("/api/health")).json();
  const title = `navigation-offline-${testInfo.project.name}-${Date.now().toString(36)}`;
  const response = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title },
  });
  expect(response.ok()).toBe(true);
  const deckId: string = (await response.json()).document.deckId;
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(await openDeckAction(page, "Delete")).toBeVisible();

  let failDirectory = true;
  let failDeck = true;
  let deckErrorStatus = 503;
  await page.route("**/api/decks", async (route) => {
    if (!failDirectory) {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 503, json: { error: "Directory refresh unavailable" } });
  });
  await page.route(`**/api/decks/${deckId}`, async (route) => {
    if (!failDeck) {
      await route.continue();
      return;
    }
    await route.fulfill({ status: deckErrorStatus, json: { error: "Deck refresh unavailable" } });
  });
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await expect(page.getByText("Directory refresh unavailable", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: `${title} Commander deck Commander not set`, exact: true }).click();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByText("Deck refresh unavailable", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Deck is unavailable", exact: true })).toHaveCount(0);

  // A fresh direct visit has no retained workspace and must report failure truthfully.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Deck is unavailable", exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toHaveCount(0);
  failDeck = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("deck-retry.png") });
  failDirectory = false;
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await expect(
    page.getByRole("button", { name: `${title} Commander deck Commander not set`, exact: true }),
  ).toBeVisible();
  failDeck = true;
  deckErrorStatus = 404;
  await page.getByRole("button", { name: `${title} Commander deck Commander not set`, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Deck is unavailable", exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toHaveCount(0);
});

test("Decks reopening retains exact artwork and prices while card facts refresh", async ({ page }, testInfo) => {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  const title = `navigation-art-${testInfo.project.name}-${Date.now().toString(36)}`;
  await page.goto("/#decks");
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import a deck", exact: true });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: `${title}.txt`,
    mimeType: "text/plain",
    buffer: Buffer.from("1 Fixture Lore (LORE) L01"),
  });
  await dialog.getByRole("button", { name: "Review import", exact: true }).click();
  await dialog.getByRole("button", { name: "Create deck", exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  const artwork = page.locator(".deck-entry-thumbnail img");
  await expect(artwork).toHaveCount(1);
  const source = await artwork.getAttribute("src");
  const price = page.locator(".deck-price-summary");
  // D127: an unpriced fixture shows no price chip, before and after the reopen.
  await expect(price).toHaveCount(0);
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();

  const headPattern = /\/api\/decks\/[^/?]+$/;
  const headRead = requestGate();
  let headRequested = false;
  await page.route(headPattern, async (route) => {
    headRequested = true;
    const response = await route.fetch();
    await headRead.promise;
    await route.fulfill({ response });
  });
  const factsRead = requestGate();
  const factsPattern = /\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/;
  let factsRequested = false;
  await page.route(factsPattern, async (route) => {
    factsRequested = true;
    const response = await route.fetch();
    await factsRead.promise;
    await route.fulfill({ response });
  });
  await page.goBack();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect.poll(() => headRequested).toBe(true);
  await expect(artwork).toHaveCount(1);
  expect(factsRequested).toBe(false);
  headRead.release();
  await page.unroute(headPattern);
  await expect.poll(() => factsRequested).toBe(true);
  await expect(artwork).toHaveCount(1);
  await expect(artwork).toHaveAttribute("src", source!);
  await expect(price).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("retained-deck-artwork.png") });
  const refreshedFacts = page.waitForResponse(factsPattern);
  factsRead.release();
  await refreshedFacts;

  // A cold open has no retained facts. Even then an error must release the rows.
  await page.unroute(factsPattern);
  await page.route(factsPattern, (route) => route.fulfill({ status: 503, json: { error: "Facts fixture failure" } }));
  await page.reload();
  await expect(
    page.getByRole("alert").filter({ hasText: "Card facts unavailable: Facts fixture failure" }),
  ).toBeVisible();
  await expect(page.locator(".deck-entry-row")).toHaveCount(1);
  await expect(page.getByText("Loading card details…", { exact: true })).toHaveCount(0);
});

test("a deck opened while another deck's queued save runs loads and stays editable", async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now().toString(36)}`;
  const first = await seedDeck(page, `Leaving save ${suffix}`);
  const second = await seedDeck(page, `Opened next ${suffix}`);
  const savedQuantity = async (deckId: string) =>
    (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version.entries[0].quantity as number;
  const gates = [requestGate(), requestGate()];
  let posts = 0;
  await page.route(`**/api/decks/${first.deckId}/versions`, async (route) => {
    if (route.request().method() === "POST") await gates[posts++]?.promise;
    await route.continue();
  });
  const add = page.getByRole("button", { name: "Increase Fixture Art 01 quantity", exact: true });

  await page.goto(`/#decks/${first.deckId}`);
  await openDeckRows(page);
  await add.click();
  await expect.poll(() => posts).toBe(1);
  // The second change waits behind the running save.
  await add.click();
  await page.evaluate(() => {
    window.location.hash = "#decks";
  });
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, second.deckId);
  await expect(page.locator("#decks-title")).toHaveText(`Opened next ${suffix}`);
  gates[0]!.release();
  await expect.poll(() => posts).toBe(2);
  gates[1]!.release();

  await add.click();
  await expect.poll(() => savedQuantity(second.deckId)).toBe(3);
  expect(await savedQuantity(first.deckId)).toBe(4);
  expect(posts).toBe(2);
});
