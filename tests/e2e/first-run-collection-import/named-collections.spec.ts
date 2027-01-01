import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  chooseNewCollectionDestination,
  collectionCsvFileInput,
  collectionImportPanel,
  continueCollectionImport,
  startCollectionImport,
} from "../collection-import-helpers.js";

const fixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-first-run-synthetic.csv", import.meta.url),
);

test("empty Collection imports a ManaBox export into a new binder", async ({ page }) => {
  const binderName = "First Run Binder";
  // Hide unrelated seed binders from the overview. The picker, CSV validation,
  // guarded apply, and the new binder's count come from the real fixture API.
  await page.route(
    (url) => url.pathname === "/api/collection/named/collections",
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const collections = body.collections.filter(
        (binder: { displayName: string }) => binder.displayName === binderName,
      );
      await route.fulfill({ response, json: { ...body, collections } });
    },
  );
  await page.goto("/#collection");
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Import your collection", exact: true }).click();

  const panel = collectionImportPanel(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  await collectionCsvFileInput(page).setInputFiles(fixturePath);
  await continueCollectionImport(page);
  await (await chooseNewCollectionDestination(page)).fill(binderName);
  await startCollectionImport(page);

  await expect(panel).toBeHidden();
  const binder = page.getByRole("link", { name: binderName, exact: true });
  await expect(binder).toBeVisible();
  await expect(binder.getByText("6 Cards", { exact: true })).toBeVisible();
});
