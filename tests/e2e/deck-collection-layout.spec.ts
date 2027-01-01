import { test } from "@playwright/test";
import { checkCollectionLayout } from "./deck-collection-layout-helpers.js";

// Firefox users matter too; run the same checks there without a new lane.
// The config names a Chromium channel, which Firefox cannot start.
// biome-ignore lint/correctness/noEmptyPattern: Playwright only accepts a destructured first argument.
test.use({ browserName: "firefox", channel: [async ({}, use) => use(undefined), { scope: "worker" }] });

test("Collection rows keep pills and quantities flush at every width (Firefox) @mobile", async ({ page }, testInfo) => {
  await checkCollectionLayout(page, testInfo);
});
