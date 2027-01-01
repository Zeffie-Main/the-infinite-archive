import { test } from "@playwright/test";
import { checkCollectionLayout } from "./deck-collection-layout-helpers.js";

test("Collection rows keep pills and quantities flush at every width (Chromium) @mobile", async ({
  page,
}, testInfo) => {
  await checkCollectionLayout(page, testInfo);
});
