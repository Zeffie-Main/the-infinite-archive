import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import type { DeckDocument, DeckKitProposalsResult } from "../../packages/shared/src/index.js";
import { saveBuildDraft } from "./deck-actions-helpers.js";

async function createDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const response = await page.request.post("/api/decks", {
    headers,
    data: { title: `Builder proposals ${randomUUID()}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { document, catalogReview } = (await response.json()) as { document: DeckDocument; catalogReview: unknown };
  return { document, catalogReview, headers };
}

const disclosure = (page: Page) => page.getByRole("button", { name: /^Suggested swaps/ });
async function openBuilder(page: Page, deckId: string) {
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
}

test("build mode proposals loads on keyboard expansion and shows the missing cache @mobile", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const { document: deck } = await createDeck(page);
  const path = `/api/decks/${deck.deckId}/proposals`;
  const requestedVersions: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === path) requestedVersions.push(url.searchParams.get("versionId") ?? "");
  });

  // Scan the Build title and Commander line at full opacity, outside the 150 ms fade.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openBuilder(page, deck.deckId);
  const tray = disclosure(page);
  const missing = page.getByText("Proposed changes unavailable: deck-kit card data not found.", { exact: true });
  const notice = page.getByText("Swaps are untested and may not perform well.", { exact: true });
  await expect(tray).toHaveAttribute("aria-expanded", "false");
  await expect(missing).toBeHidden();
  await expect(notice).toBeHidden();
  expect(requestedVersions).toEqual([]);

  await tray.press("Enter");
  await expect(tray).toHaveAttribute("aria-expanded", "true");
  await expect(missing).toBeVisible();
  await expect(notice).toBeVisible();
  expect(requestedVersions).toEqual([deck.version.versionId]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await tray.press("Space");
  await expect(tray).toHaveAttribute("aria-expanded", "false");
  await expect(missing).toBeHidden();
});

test("build mode proposals saves both swaps in one revision and one undo restores the deck", async ({ page }) => {
  const { document, catalogReview, headers } = await createDeck(page);
  const deckPath = `/api/decks/${document.deckId}`;
  const name = (card: number) => `Fixture Art 0${card}`;
  const oracleId = (card: number) => `40000000-0000-4000-8000-00000000000${card}`;
  const entries = [1, 2].map((card) => ({
    entryId: randomUUID(),
    name: name(card),
    board: "mainboard",
    quantity: 1,
    identity: { state: "known", oracleId: oracleId(card) },
    printing: { state: "unlocked" },
  }));
  const seeded = await page.request.post(`${deckPath}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...document, version: { ...document.version, entries } },
    },
  });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  const savedVersion = async (): Promise<DeckDocument["version"]> =>
    (await (await page.request.get(deckPath)).json()).document.version;
  const before = await savedVersion();
  const result: DeckKitProposalsResult = {
    status: "ok",
    proposals: [1, 2].map((cut) => ({
      id: String(cut),
      status: "checked",
      cut: { name: name(cut), quantity: 1 },
      add: { name: name(cut + 2), oracleId: oracleId(cut + 2), priceUsd: null },
      target: { label: "ramp", before: 2, after: 3, improved: true },
      rationale: ["Adds ramp."],
      provisionalReasons: [],
    })),
    pins: {
      kit: { libSha256: "sha256:kit" },
      cardData: { sha256: "sha256:cards" },
      profile: { id: "commander", version: "1", hash: "sha256:profile" },
    },
  };
  await page.route(`**${deckPath}/proposals?versionId=${before.versionId}`, (route) => route.fulfill({ json: result }));
  await openBuilder(page, document.deckId);
  await disclosure(page).click();
  await page.getByRole("button", { name: "Stage Cut Fixture Art 01 → Add Fixture Art 03" }).click();
  await page.getByRole("button", { name: "Stage Cut Fixture Art 02 → Add Fixture Art 04" }).click();
  await page.getByRole("button", { name: "Apply 2 swaps" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion()).revision).toBe(before.revision + 1);
  expect((await savedVersion()).entries.map(({ name }) => name)).toEqual([name(3), name(4)]);
  await expect(page.getByText("The deck changed since these proposals. Refresh to update them.")).toBeVisible();

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion()).revision).toBe(before.revision + 2);
  expect((await savedVersion()).entries).toEqual(before.entries);
});

test("build mode proposals shows the untested notice and both pictures open the expanded card view @mobile", async ({
  page,
}) => {
  const mobileViewport = (page.viewportSize()?.width ?? 0) <= 480;
  const { document: deck, catalogReview, headers } = await createDeck(page);
  const deckPath = `/api/decks/${deck.deckId}`;
  const card = (number: number) => ({
    name: `Fixture Art 0${number}`,
    oracleId: `40000000-0000-4000-8000-00000000000${number}`,
    printingId: `30000000-0000-4000-8000-00000000000${number}`,
  });
  const cut = card(1);
  const add = card(3);
  const seeded = await page.request.post(`${deckPath}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: deck.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...deck,
        version: {
          ...deck.version,
          entries: [
            {
              entryId: randomUUID(),
              name: cut.name,
              board: "mainboard",
              quantity: 1,
              identity: { state: "known", oracleId: cut.oracleId },
              printing: { state: "unlocked" },
            },
          ],
        },
      },
    },
  });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  const versionId = (await seeded.json()).document.version.versionId as string;
  const result: DeckKitProposalsResult = {
    status: "ok",
    proposals: [
      {
        id: "1",
        status: "provisional",
        cut: { name: cut.name, quantity: 1, printingId: cut.printingId },
        add: { name: add.name, oracleId: add.oracleId, priceUsd: "1.25", printingId: add.printingId },
        target: { label: "ramp", before: 2, after: 3, improved: true },
        rationale: ["Adds ramp."],
        provisionalReasons: ["Unreviewed role tags."],
      },
    ],
    pins: {
      kit: { libSha256: "sha256:kit" },
      cardData: { sha256: "sha256:cards" },
      profile: { id: "commander", version: "1", hash: "sha256:profile" },
    },
  };
  await page.route(`**${deckPath}/proposals?versionId=${versionId}`, (route) => route.fulfill({ json: result }));

  await openBuilder(page, deck.deckId);
  await disclosure(page).click();
  await expect(page.getByText("Swaps are untested and may not perform well.", { exact: true })).toBeVisible();
  await expect(page.getByText("Provisional", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: `Stage Cut ${cut.name} → Add ${add.name}` })).toBeVisible();
  await expect(page.locator(".build-proposal-supplement")).toContainText("$1.25");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // #1517: the pictures are always a grid, with no per-panel view control.
  const panel = page.locator(".build-proposals");
  const grid = panel.locator("ul").first();
  await expect(grid).toHaveCSS("display", "grid");
  const columns = await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
  expect(columns).toBe(mobileViewport ? 1 : 3);
  const artWidth = (await panel.locator(".build-proposal-art-frame").first().boundingBox())?.width ?? 0;
  expect(artWidth).toBeGreaterThan(117);
  await expect(panel.getByRole("combobox")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^(List|Grid|View)$/ })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  const cutButton = page.getByRole("button", { name: `View Cut ${cut.name} card details` });
  await cutButton.click();
  const cutDialog = page.getByRole("dialog", { name: cut.name });
  await expect(cutDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(cutDialog).toHaveCount(0);
  await expect(cutButton).toBeFocused();

  const addButton = page.getByRole("button", { name: `View Add ${add.name} card details` });
  await addButton.click();
  await expect(page.getByRole("dialog", { name: add.name })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
