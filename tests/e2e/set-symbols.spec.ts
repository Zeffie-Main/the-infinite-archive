import { access, rmdir, rm } from "node:fs/promises";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { PrintingImageCache, setSymbolCacheDirectory } from "../../packages/data/src/image-cache.js";

// The acceptance server publishes its isolated fixture media cache; the test
// seeds one authored symbol there, then denies every non-loopback browser
// request so the symbol can only come from the warmed local route.
const setCode = "art";
const symbolSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';
const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
let cacheRoot = "";
let entryDirectory = "";
let seeded = false;

test.beforeAll(async ({ request }) => {
  const ownership = (await (await request.get("/test-control/ownership")).json()) as {
    imageCacheDirectory?: unknown;
  };
  if (typeof ownership.imageCacheDirectory !== "string" || !ownership.imageCacheDirectory) {
    throw new Error("The acceptance server did not publish its isolated image cache root.");
  }
  cacheRoot = ownership.imageCacheDirectory;
  entryDirectory = setSymbolCacheDirectory(cacheRoot, setCode);
  seeded = await access(entryDirectory).then(
    () => false,
    () => true,
  );
  const cache = new PrintingImageCache(
    cacheRoot,
    async () => new Response(symbolSvg, { headers: { "content-type": "image/svg+xml" } }),
  );
  await cache.fetchAndStoreSetSymbol({ setCode });
});

test.afterAll(async () => {
  if (!seeded || !entryDirectory) return;
  await rm(entryDirectory, { recursive: true, force: true });
  await rmdir(join(cacheRoot, "v1", "sets")).catch(() => undefined);
});

test("warmed set symbols render offline from the loopback route", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const nonLoopback: string[] = [];
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && message.location().url.includes("/api/set-symbols/"))
      consoleErrors.push(message.text());
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.protocol !== "http:" && url.protocol !== "https:") return route.continue();
    if (!loopbackHosts.has(url.hostname)) {
      nonLoopback.push(url.href);
      return route.abort("blockedbyclient");
    }
    if (url.pathname.startsWith("/api/set-symbols/") && url.pathname !== `/api/set-symbols/${setCode}`) {
      return route.fulfill({ status: 204, headers: { "x-mtg-tool-set-symbol": "missing" } });
    }
    return route.continue();
  });

  await page.goto("/#cards");
  await page.locator(".card-directory-toolbar").getByLabel("Sort by").selectOption("rarity");

  const artTile = page.locator(".card-directory-option").filter({ hasText: "Fixture Art 01" }).first();
  await expect(artTile).toBeVisible();
  const artLoader = artTile.locator(".set-icon-loader");
  await expect(artLoader).toHaveAttribute("src", `/api/set-symbols/${setCode}`);
  await expect
    .poll(() => artLoader.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0))
    .toBe(true);
  await expect(artTile.locator(".set-icon:not(.set-icon--fallback)")).toHaveCount(1);
  await expect(artTile.locator(".set-icon-wrap")).toHaveAttribute("aria-label", /ART set icon/);

  // An uncached/unknown symbol keeps the explicit set-code/◇ fallback. The
  // route's 204 missing answer must not log a failed-resource console error.
  const loreTile = page.locator(".card-directory-option").filter({ hasText: "Fixture Lore" }).first();
  await expect(loreTile.locator(".set-icon-wrap")).toHaveAttribute("aria-label", /set icon unavailable/);
  await expect(loreTile.locator(".set-icon--fallback")).toBeVisible();
  expect(consoleErrors).toEqual([]);

  expect(nonLoopback).toEqual([]);
  // Scan the affected tiles, not the shell's pre-existing page-level heading.
  const scan = await new AxeBuilder({ page }).include(".card-directory-option").analyze();
  expect(scan.violations).toEqual([]);
  await testInfo.attach("set-symbols", {
    body: JSON.stringify({ setCode, nonLoopback }),
    contentType: "application/json",
  });
});
