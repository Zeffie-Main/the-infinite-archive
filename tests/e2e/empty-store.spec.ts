import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { buildApp } from "../../apps/api/src/app.js";
import { sha256File } from "../../packages/data/src/backup.js";
import {
  activateInitialProductionComposition,
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../packages/data/scripts/catalog-production-application.js";
import { initializeProductionCatalogStore } from "../../packages/data/scripts/catalog-production-bootstrap.js";
import { createNamedCollectionFixture } from "../../packages/data/scripts/named-collection-api-fixture.js";

const CARD_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';

test("every top-level tab opens cleanly with an empty store", async ({ page }) => {
  test.setTimeout(180_000);
  process.env.SQLITE_USE_URI ??= "1";
  const fixture = await createNamedCollectionFixture({ commanderFacts: true });
  let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const destination = join(fixture.root, "empty-store");
    await initializeProductionCatalogStore({
      conversionDirectory: fixture.paths.converted,
      destinationDirectory: destination,
      composition: true,
      commanderFacts: true,
      empty: true,
    });
    const checkpointPath = join(destination, "initialization.json");
    const checkpointPin = await sha256File(checkpointPath);
    const handle = await readProductionApplicationHandle(checkpointPath, checkpointPin);
    await activateInitialProductionComposition(handle);
    stores = await openProductionApplicationStores(handle);
    app = await buildApp({
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
      catalogMaintenanceStore: stores.runtimeMaintenance,
      backupDirectory: join(fixture.root, "empty-backups"),
      catalogDatabasePath: false,
      imageCacheDirectory: false,
      serveWeb: true,
      webRoot: resolve("apps/web/dist"),
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });

    // Card art and set symbols are presentation only; serve them locally so the
    // fixture never reaches the network and the console stays clean.
    for (const pattern of ["**/api/images/**", "**/api/set-symbols/**"]) {
      await page.route(pattern, (route) =>
        route.fulfill({ status: 200, contentType: "image/svg+xml", body: CARD_IMAGE_SVG }),
      );
    }

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") {
        consoleErrors.push(`${message.text()} @ ${message.location().url}`);
      }
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    const expectClean = async (screen: string) => {
      await page.waitForLoadState("networkidle");
      expect(consoleErrors, `${screen}: console errors`).toEqual([]);
      expect(pageErrors, `${screen}: page errors`).toEqual([]);
      expect(await page.locator('[role="alert"]:visible').allTextContents(), `${screen}: error alerts`).toEqual([]);
      expect(
        await page
          .locator(".notice--error:visible, .collection-overview-warning:visible, .deck-save-failure:visible")
          .count(),
        `${screen}: error banners`,
      ).toBe(0);
    };

    const visit = async (tab: string, screen: string, assertScreen: () => Promise<void>) => {
      await page.getByRole("link", { name: tab, exact: true }).click();
      await assertScreen();
      await expectClean(screen);
    };

    await page.goto(`${origin}/#cards`);
    await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();
    await expect(page.locator(".card-directory-option").first()).toBeVisible();
    await expectClean("Cards");

    await visit("Collections", "Collections", async () => {
      await expect(page.getByRole("heading", { name: "Your collections", exact: true })).toBeVisible();
      await expect(page.getByTitle("New binder", { exact: true })).toBeEnabled();
    });

    await visit("Decks", "Decks", async () => {
      await expect(page.getByRole("heading", { name: "Decks", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /Create new deck/ })).toBeVisible();
      await expect(page.getByText("No decks saved yet. Create a deck or import a list.")).toBeVisible();
    });

    await page.getByRole("tab", { name: "Explore", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Explore", exact: true })).toBeVisible();
    await expect(page.locator(".precon-tile").first()).toBeVisible();
    await expectClean("Explore");

    await visit("Wishlist", "Wishlist", async () => {
      await expect(page.getByRole("button", { name: /New wishlist/ })).toBeVisible();
      await expect(page.getByRole("heading", { name: "No wishlists yet", exact: true })).toBeVisible();
      await expect(page.locator(".deck-tile")).toHaveCount(0);
    });

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
    await expectClean("Settings");
    await page.getByRole("button", { name: "Close", exact: true }).click();
  } finally {
    await app?.close().catch(() => undefined);
    stores?.close();
    await fixture.dispose();
  }
});
