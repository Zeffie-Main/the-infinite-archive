import { resolve } from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import { buildApp } from "../../apps/api/src/app.js";
import { createNamedCollectionFixture } from "../../packages/data/scripts/named-collection-api-fixture.js";

test("Cards creates revision one and Collections appends through enforced catalog reviews", async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = await createNamedCollectionFixture({
    seedOriginal(sqlite) {
      // The migration fixture's intentionally non-UUID deck cannot be opened by the browser.
      sqlite.exec("DELETE FROM deck_heads WHERE deck_id = 'deck';");
    },
  });
  const app = await buildApp({
    catalogReadStore: fixture.counted.reader,
    catalogWriteStore: fixture.counted.writer,
    catalogDatabasePath: false,
    webRoot: resolve("apps/web/dist"),
    imageCacheDirectory: false,
  });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const api = (path: string) => `${origin}${path}`;
    const health = (await app.inject({ url: "/api/health" })).json();
    const headers = { host: new URL(origin).host, origin, "x-mtg-tool-write-token": health.writeToken };
    const destination = { kind: "existing", collectionId: fixture.ids.idA };
    const csv = fixture.csvA;
    const imported = await app.inject({
      method: "POST",
      url: "/api/collection/named/import/preview",
      headers,
      payload: { csv, destination },
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const reviewed = imported.json();
    const applied = await app.inject({
      method: "POST",
      url: "/api/collection/named/import/apply",
      headers,
      payload: {
        csv,
        destination: reviewed.destination,
        contentSha256: reviewed.preview.contentSha256,
        sourceContentSha256: reviewed.preview.sourceContentSha256,
        destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
        expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
        expectedCatalogReview: reviewed.expectedCatalogReview,
      },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    const directory = async () => (await app.inject({ url: "/api/decks", headers })).json();
    const before = await directory();
    expect(before.catalogReview).toBeDefined();
    const unbound = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Unbound probe" },
    });
    expect(unbound.statusCode, unbound.body).toBe(400);
    expect(unbound.body).toContain("complete catalog review binding");
    const sourceBefore = await fixture.sourceState(fixture.ids.nsA);

    await page.goto(api("/#cards"));
    const cardsTrigger = page.locator(".card-directory-option .add-to-deck-trigger").first();
    // Center the trigger without a smooth scroll, which would dismiss the pointer menu.
    const openAddMenu = async (trigger: Locator) => {
      await trigger.evaluate(async (element) => {
        element.scrollIntoView({ block: "center", behavior: "instant" });
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      await trigger.click();
    };
    await openAddMenu(cardsTrigger);
    await page.getByRole("menuitem", { name: "Add to new deck…" }).click();
    const menu = page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ });
    const title = "Cards atomic create";
    await menu.getByRole("textbox", { name: "Deck name" }).fill(title);
    await menu.getByRole("spinbutton", { name: "Quantity" }).fill("3");
    const create = menu.getByRole("button", { name: "Create and add" });
    const liveDirectory = await (await page.request.get(api("/api/decks"))).json();
    // Serve a stale directory without a nested fetch; only the GET the click makes is changed.
    await page.route(
      api("/api/decks"),
      (route) =>
        route.request().method() === "GET"
          ? route.fulfill({
              json: { ...liveDirectory, catalogReview: { ...liveDirectory.catalogReview, storeId: "stale" } },
            })
          : route.fallback(),
      { times: 1 },
    );
    const refusedCreate = page.waitForResponse(
      (response) => response.url() === api("/api/decks") && response.request().method() === "POST",
      { timeout: 10_000 },
    );
    await create.click();
    expect((await refusedCreate).status()).toBe(409);
    await expect(menu.getByRole("alert")).toBeVisible();
    expect((await directory()).decks).toEqual(before.decks);

    let versionPosts = 0;
    let createPosts = 0;
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      if (request.url() === api("/api/decks")) createPosts += 1;
      if (request.url().endsWith("/versions")) versionPosts += 1;
    });
    await page.route(api("/api/decks"), async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      expect(response.status(), await response.text()).toBe(201);
      await route.abort();
    });
    await create.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    const check = menu.getByRole("button", { name: "Check saved result" });
    await expect(check).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(cardsTrigger).toBeFocused();
    await openAddMenu(cardsTrigger);
    await page.getByRole("menuitem", { name: "Add to new deck…" }).click();
    await check.click();
    await expect(menu.getByRole("status")).toHaveText(`Added to “${title}”.`);
    expect(createPosts).toBe(1);
    expect(versionPosts).toBe(0);
    const afterCreate = await directory();
    expect(afterCreate.decks).toHaveLength(before.decks.length + 1);
    const deckId = afterCreate.decks.find((deck: { title: string }) => deck.title === title).deckId;
    const deckPath = `/api/decks/${deckId}`;
    const readDeck = async () => (await app.inject({ url: deckPath, headers })).json();
    const first = await readDeck();
    expect(first.document.version).toMatchObject({
      revision: 1,
      previousVersionId: null,
      entries: [{ board: "mainboard", quantity: 3, identity: { state: "known" } }],
    });
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: {
        title: "Duplicate must not create another deck",
        initialEntry: first.document.version.entries[0],
        expectedCatalogReview: afterCreate.catalogReview,
      },
    });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect((await directory()).decks).toEqual(afterCreate.decks);
    const other = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Another destination", expectedCatalogReview: afterCreate.catalogReview },
    });
    expect(other.statusCode, other.body).toBe(201);

    await page.goto(api(`/#collection/named/${fixture.ids.idA}`));
    const binderCards = page.getByRole("region", { name: "Collection contents" });
    await openAddMenu(binderCards.getByRole("button", { name: /Add .* to a deck or wishlist/ }));
    await page.getByRole("menuitem", { name: "Add to existing deck…" }).click();
    await menu.getByRole("combobox", { name: "Deck", exact: true }).selectOption(deckId);
    await menu.getByRole("combobox", { name: "Board" }).selectOption("sideboard");
    await menu.getByRole("spinbutton", { name: "Quantity" }).fill("4");
    const append = menu.getByRole("button", { name: "Add card" });
    await page.route(
      api(deckPath),
      async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.document.version.versionId = "11111111-1111-4111-8111-111111111111";
        await route.fulfill({ response, json });
      },
      { times: 1 },
    );
    const refusedAppend = page.waitForResponse(api(`${deckPath}/versions`));
    await append.click();
    expect((await refusedAppend).status()).toBe(409);
    await expect(menu.getByRole("alert")).toContainText("Deck changed after it was read");
    expect((await readDeck()).document).toEqual(first.document);

    const appendPath = api(`${deckPath}/versions`);
    const originalPost = page.waitForRequest(appendPath, { timeout: 10_000 });
    await page.route(appendPath, (route) => route.abort(), { times: 1 });
    await append.click();
    const dropped = (await originalPost).postDataJSON();
    await check.click();
    const retry = menu.getByRole("button", { name: "Retry add" });
    await expect(retry).toBeEnabled();
    expect(versionPosts).toBe(2);
    expect((await readDeck()).document).toEqual(first.document);
    const retryPost = page.waitForRequest(appendPath, { timeout: 10_000 });
    await retry.click();
    const retried = (await retryPost).postDataJSON();
    expect(retried.expectedActiveVersionId).toBe(dropped.expectedActiveVersionId);
    expect(retried.document.version.entries).toEqual(dropped.document.version.entries);
    await expect(menu.getByRole("status")).toHaveText(`Added to “${title}” on the Sideboard.`);
    const { document } = await readDeck();
    expect(document.version.revision).toBe(2);
    expect(document.version.previousVersionId).toBe(first.document.version.versionId);
    expect(document.version.entries).toHaveLength(2);
    expect(document.version.entries).toEqual(
      expect.arrayContaining([
        first.document.version.entries[0],
        expect.objectContaining({
          board: "sideboard",
          quantity: 4,
          identity: { state: "known", oracleId: sourceBefore.lots[0]?.oracle_id },
          printing: {
            state: "printing",
            printingId: fixture.printingId,
            finish: { state: "exact", value: fixture.finish },
          },
        }),
      ]),
    );
    expect(await fixture.sourceState(fixture.ids.nsA)).toEqual(sourceBefore);
    expect(versionPosts).toBe(3);

    await menu.getByRole("button", { name: "Back" }).click();
    await page.getByRole("menuitem", { name: "Add to existing deck…" }).click();
    const otherId = other.json().document.deckId;
    await menu.getByRole("combobox", { name: "Deck", exact: true }).selectOption(otherId);
    await append.click();
    await expect(menu.getByRole("status")).toHaveText("Added to “Another destination” on the Sideboard.");
    const otherSaved = (await app.inject({ url: `/api/decks/${otherId}`, headers })).json().document;
    expect(otherSaved.version).toMatchObject({ revision: 2, entries: [{ board: "sideboard", quantity: 4 }] });
    expect((await readDeck()).document).toEqual(document);
    expect(versionPosts).toBe(4);

    await menu.getByRole("spinbutton", { name: "Quantity" }).fill("5");
    const otherVersions = `/api/decks/${otherId}/versions`;
    await page.route(api(otherVersions), (route) => route.abort(), { times: 1 });
    await append.click();
    await check.click();
    await expect(retry).toBeEnabled();
    const concurrentEdit = await app.inject({
      method: "POST",
      url: otherVersions,
      headers,
      payload: {
        document: otherSaved,
        expectedActiveVersionId: otherSaved.version.versionId,
        expectedCatalogReview: (await directory()).catalogReview,
      },
    });
    expect(concurrentEdit.statusCode, concurrentEdit.body).toBe(200);
    await retry.click();
    await expect(menu.getByRole("alert")).toContainText("The deck changed since this add");
    expect(versionPosts).toBe(5);

    // Losing the directory after an earlier selection must not look like an empty library.
    await menu.getByRole("button", { name: "Back" }).click();
    await page.unroute(api("/api/decks"));
    await page.route(api("/api/decks"), (route) =>
      route.fulfill({ status: 503, json: { error: "Deck directory unavailable" } }),
    );
    await page.getByRole("menuitem", { name: "Add to existing deck…" }).click();
    await expect(menu.getByRole("alert")).toHaveText("Deck directory unavailable");
    await expect(append).toBeDisabled();
    expect(versionPosts).toBe(5);
  } finally {
    await app.close();
    await fixture.dispose();
  }
});
