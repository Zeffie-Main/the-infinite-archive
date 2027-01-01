import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const precons = [
  {
    id: "newest_precon",
    name: "Newest Precon",
    setCode: "new",
    setName: "Newest Set",
    releaseDate: "2026-02-01",
    commanderName: "Newest Commander",
    commanderImage: { printingId: "30000000-0000-4000-8000-000000000001", faceIndex: 0 },
    commanderTypeLine: "Legendary Planeswalker — Newest",
    colorIdentity: ["U", "R"],
  },
  {
    id: "middle_precon",
    name: "Middle Precon",
    setCode: "mid",
    setName: "Middle Set",
    releaseDate: "2025-12-01",
    commanderName: "Middle Commander",
    commanderImage: null,
    commanderTypeLine: null,
    colorIdentity: null,
  },
  {
    id: "oldest_precon",
    name: "Oldest Precon",
    setCode: "old",
    setName: "Oldest Set",
    releaseDate: "2024-01-01",
    commanderName: "Oldest Commander",
    commanderImage: { printingId: "30000000-0000-4000-8000-000000000003", faceIndex: 0 },
    commanderTypeLine: "Legendary Creature — Oldest",
    colorIdentity: ["G"],
  },
];

function entry(name: string, setCode: string, number: string, count: number, identity: "known" | "unknown") {
  return identity === "known"
    ? {
        name,
        setCode,
        number,
        count,
        scryfallId: "30000000-0000-4000-8000-000000000010",
        identity,
        printingId: "30000000-0000-4000-8000-000000000010",
        oracleId: null,
      }
    : { name, setCode, number, count, scryfallId: null, identity };
}

/** A distinct authored printing for the preview warm-up fixture rows. */
function previewPrintingId(index: number) {
  return `30000000-0000-4000-8000-${String(100 + index).padStart(12, "0")}`;
}

const tokenPrintingId = "30000000-0000-4000-8000-000000000020";
const details: Record<string, unknown> = {
  newest_precon: {
    ...precons[0],
    type: "Commander Deck",
    cardCount: 100,
    commanders: [entry("Newest Commander", "new", "001", 1, "unknown")],
    mainBoard: [entry("Mystery Card", "new", "042", 1, "unknown"), entry("Known Card", "new", "043", 98, "known")],
    tokens: [
      {
        relatedScryfallId: tokenPrintingId,
        name: "Newest Set Beast",
        typeLine: "Token Creature — Beast",
        image: { printingId: tokenPrintingId, faceIndex: 0 },
      },
    ],
  },
  middle_precon: {
    ...precons[1],
    type: "Commander Deck",
    cardCount: 100,
    commanders: [entry("Middle Commander", "mid", "001", 1, "unknown")],
    mainBoard: [entry("Middle Card", "mid", "002", 99, "unknown")],
    tokens: [],
  },
  oldest_precon: {
    ...precons[2],
    type: "Commander Deck",
    cardCount: 100,
    commanders: [entry("Oldest Commander", "old", "001", 1, "unknown")],
    mainBoard: [entry("Oldest Card", "old", "002", 99, "unknown")],
    tokens: [],
  },
};

const qaDirectory = process.env.MTG_QA_SCREENSHOTS;

async function capture(page: Page, name: string) {
  if (!qaDirectory) return;
  mkdirSync(qaDirectory, { recursive: true });
  await page.screenshot({ path: `${qaDirectory}/${name}` });
}

/** Authored precon responses: the Explore UI never reads a live precon projection in this spec. */
async function stubPrecons(
  page: Page,
  options: {
    list?: unknown[];
    failFirstList?: boolean;
    extraRows?: number;
    previewRows?: number;
    commanderArtPrintingId?: string;
    foilCard?: boolean;
  } = {},
) {
  let listRequests = 0;
  await page.route("**/api/images/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: PNG }));
  await page.route("**/api/precons", async (route) => {
    listRequests += 1;
    if (options.failFirstList && listRequests === 1) {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Fixture failure" }),
      });
      return;
    }
    await route.fulfill({ status: 200, json: { precons: options.list ?? precons } });
  });
  const factsToken = {
    relatedScryfallId: "10000000-0000-4000-8000-000000000006",
    name: "Treasure",
    typeLine: "Token Artifact — Treasure",
    image: { printingId: "30000000-0000-4000-8000-000000000010", faceIndex: 0 },
    creators: [{ oracleId: "10000000-0000-4000-8000-000000000006", name: "Known Card" }],
  };
  await page.route("**/api/precons/*/facts", async (route) => {
    const unknown = { state: "unknown", reason: "unresolved" };
    const entries = [
      {
        entryId: "10000000-0000-4000-8000-000000000001",
        board: "commander",
        quantity: 1,
        name: "Newest Commander",
        identity: { state: "unknown", unresolvedId: "10000000-0000-4000-8000-000000000003", reason: "unresolved" },
        printing: { state: "unlocked" },
      },
      {
        entryId: "10000000-0000-4000-8000-000000000002",
        board: "mainboard",
        quantity: 1,
        name: "Mystery Card",
        identity: { state: "unknown", unresolvedId: "10000000-0000-4000-8000-000000000004", reason: "unresolved" },
        printing: { state: "unlocked" },
      },
      {
        entryId: "10000000-0000-4000-8000-000000000005",
        board: "mainboard",
        quantity: 98 - (options.extraRows ?? 0),
        name: "Known Card",
        identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000006" },
        printing: options.foilCard
          ? {
              state: "printing",
              printingId: "30000000-0000-4000-8000-000000000010",
              finish: { state: "exact", value: "foil" },
            }
          : { state: "unlocked" },
      },
      ...Array.from({ length: options.previewRows ?? 0 }, (_, index) => ({
        entryId: `50000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        board: "mainboard",
        quantity: 1,
        name: `Preview Card ${index + 1}`,
        identity: {
          state: "known",
          oracleId: `40000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        },
        printing: { state: "unlocked" },
      })),
      ...Array.from({ length: options.extraRows ?? 0 }, (_, index) => {
        const entryId = `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        return {
          entryId,
          board: "mainboard",
          quantity: 1,
          name: `Scroll Fixture Card ${index + 1}`,
          identity: { state: "unknown", unresolvedId: entryId, reason: "unresolved" },
          printing: { state: "unlocked" },
        };
      }),
    ];
    const facts = entries.map((entry, index) => {
      const previewIndex = entry.name.startsWith("Preview Card ")
        ? Number(entry.name.slice("Preview Card ".length)) - 1
        : -1;
      return {
        entryId: entry.entryId,
        manaValue: index === 2 ? { state: "known", value: 3 } : unknown,
        type: index === 2 ? { state: "known", value: "Creature" } : unknown,
        colors: unknown,
        rarity: unknown,
        set: unknown,
        manaCost: unknown,
        art:
          index === 0 && options.commanderArtPrintingId
            ? {
                state: "known",
                printingId: options.commanderArtPrintingId,
                faceIndex: 0,
                setCode: "new",
                collectorNumber: "001",
                rarity: unknown,
                previewKind: "assigned",
                smallImage: false,
              }
            : index === 2
              ? {
                  state: "known",
                  printingId: "30000000-0000-4000-8000-000000000010",
                  faceIndex: 0,
                  setCode: "new",
                  collectorNumber: "043",
                  rarity: unknown,
                  previewKind: "assigned",
                  smallImage: false,
                }
              : previewIndex >= 0
                ? {
                    state: "known",
                    printingId: previewPrintingId(previewIndex),
                    faceIndex: 0,
                    setCode: "prv",
                    collectorNumber: String(previewIndex + 1).padStart(3, "0"),
                    rarity: unknown,
                    previewKind: "assigned",
                    smallImage: true,
                  }
                : unknown,
      };
    });
    const preconId = new URL(route.request().url()).pathname.split("/")[3] ?? "";
    await route.fulfill({
      status: 200,
      json: { entries, facts, tokens: preconId === "newest_precon" ? [] : [factsToken] },
    });
  });
  await page.route("**/api/cards/deck-tokens*", (route) => {
    const oracleIds = new URL(route.request().url()).searchParams.get("oracleIds")?.split(",");
    if (!oracleIds?.includes("10000000-0000-4000-8000-000000000006")) return route.fulfill({ json: { tokens: [] } });
    return route.fulfill({
      json: {
        tokens: [
          {
            relatedScryfallId: "10000000-0000-4000-8000-000000000006",
            name: "Treasure",
            typeLine: "Token Artifact — Treasure",
            image: { printingId: "30000000-0000-4000-8000-000000000010", faceIndex: 0 },
            creators: [{ oracleId: "10000000-0000-4000-8000-000000000006", name: "Known Card" }],
          },
        ],
      },
    });
  });
  await page.route("**/api/precons/*", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    const detail = details[id];
    if (!detail) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Precon not found" }),
      });
      return;
    }
    await route.fulfill({ status: 200, json: detail });
  });
}

async function stubPreconCardPrintings(
  page: Page,
  options: { delayMs?: number; names?: Record<string, string>; secondFacePrintingId?: string } = {},
) {
  await page.route("**/api/cards/printings?*", async (route) => {
    const url = new URL(route.request().url());
    const ids = url.searchParams.get("printingIds")?.split(",") ?? [
      url.searchParams.get("printingId") ?? "30000000-0000-4000-8000-000000000010",
    ];
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const unknown = { state: "unknown", reason: "not-in-source" };
    const envelope = (printingId: string) => {
      const faceIndexes = options.secondFacePrintingId === printingId ? [0, 1] : [0];
      return {
        state: "resolved",
        card: { canonicalName: "Known Card", resolvedPrintingId: printingId },
        filters: {
          comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
          asOf: "2026-02-01T00:00:00.000Z",
        },
        variants: [
          {
            printingId,
            canonicalName: "Known Card",
            printedName: options.names?.[printingId] ?? "Known Card",
            setCode: "NEW",
            setName: "Newest Set",
            collectorNumber: "043",
            language: "en",
            releasedAt: { state: "known", value: "2026-02-01" },
            rarity: { state: "known", value: "rare" },
            games: ["paper"],
            finish: "nonfoil",
            eligible: true,
            exclusionReasons: [],
            observations: [],
            images: faceIndexes.map((faceIndex) => ({
              faceIndex,
              status: "highres_scan",
              smallUri: { state: "known", value: `https://example.test/${printingId}/${faceIndex}/small.jpg` },
              normalUri: { state: "known", value: `https://example.test/${printingId}/${faceIndex}/normal.jpg` },
            })),
            textFaces: faceIndexes.map((faceIndex) => ({
              faceIndex,
              oracleText: {
                state: "known",
                value: faceIndex === 0 ? "Fixture oracle text." : "Fixture reverse-face oracle text.",
              },
              printedText: unknown,
              flavorText: unknown,
              oracleSource: { state: "known", value: printingId },
              printingSource: { state: "known", value: printingId },
            })),
            comparisonPrice: { state: "missing" },
            isResolvedPrinting: true,
          },
        ],
        coverage: {
          totalPrintings: 1,
          totalVariants: 1,
          eligibleVariants: 1,
          knownComparisonPrices: 0,
          unknownComparisonPrices: 0,
          missingComparisonPrices: 1,
          conflictingObservations: 0,
          providers: [],
        },
      };
    };
    if (url.searchParams.has("printingIds")) {
      await route.fulfill({
        status: 200,
        json: { printings: ids.map((printingId) => ({ printingId, result: envelope(printingId) })) },
      });
      return;
    }
    await route.fulfill({ status: 200, json: envelope(ids[0]!) });
  });
}

async function expectNoHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
}

function seriousViolations(violations: Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"]) {
  return violations.filter(({ impact }) => impact === "serious" || impact === "critical");
}

test("Explore restores scroll and keeps controls sticky @mobile", async ({ page }, info) => {
  const width = info.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: 900 });
  const list = Array.from({ length: 30 }, (_, index) => ({
    ...precons[0],
    id: index === 0 ? "newest_precon" : `fixture_${index}`,
    name: `Fixture ${index}`,
    setCode: `set${index}`,
    setName: `Set ${index}`,
  }));
  await stubPrecons(page, { list, extraRows: 40 });
  await page.goto("/#decks/explore");
  await expect(page.locator(".precon-tile")).toHaveCount(30);
  const searchAtTop = (await page.locator(".precon-search input").boundingBox())!;
  await page.evaluate(() => window.scrollTo(0, 1500));
  const top = await page.locator(".topbar").boundingBox();
  // The search and sort stay in place right under the pinned tabs (#1829).
  const tabs = (await page.locator(".deck-library-header").boundingBox())!;
  for (const control of [page.getByRole("combobox", { name: "Sort" }), page.locator(".precon-search input")]) {
    const box = await control.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(tabs.y + tabs.height - 1);
    expect(box!.y).toBeLessThanOrEqual(tabs.y + tabs.height + 60);
  }
  const searchBox = (await page.locator(".precon-search input").boundingBox())!;
  const sortBox = (await page.getByRole("combobox", { name: "Sort" }).boundingBox())!;
  expect(Math.abs(searchBox.y - sortBox.y)).toBeLessThanOrEqual(4);
  expect(sortBox.x).toBeGreaterThan(searchBox.x);
  expect(Math.abs(searchBox.y - searchAtTop.y)).toBeLessThanOrEqual(1);
  expect(searchBox.y - tabs.y - tabs.height).toBeGreaterThanOrEqual(8);
  await expect(page.getByText("Commander precons from the pinned precon directory.")).toHaveCount(0);
  const tile = page.locator(".precon-tile").nth(5);
  await tile.scrollIntoViewIfNeeded();
  const saved = await page.evaluate(() => window.scrollY);
  // Use the known detail fixture while retaining a long list.
  await page
    .locator(".precon-tile")
    .first()
    .evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator(".precon-detail")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.evaluate(() => window.scrollTo(0, 1500));
  for (const control of [
    page.getByRole("button", { name: "Back to Explore" }),
    page.getByRole("button", { name: "Deck stats" }),
  ]) {
    const box = await control.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(top!.y + top!.height - 1);
    expect(box!.y).toBeLessThanOrEqual(top!.y + top!.height + 120);
  }
  await page.getByRole("button", { name: "Back to Explore" }).click();
  await expect.poll(async () => Math.abs((await page.evaluate(() => window.scrollY)) - saved)).toBeLessThanOrEqual(5);
  await page.locator(".precon-search input").fill("Fixture 0");
  await page.locator(".precon-tile").first().click();
  await page.getByRole("button", { name: "Back to Explore" }).click();
  // #1663: returning keeps the search that filtered the list.
  await expect(page.locator(".precon-search input")).toHaveValue("Fixture 0");
  expect(await page.evaluate(() => window.scrollY <= document.documentElement.scrollHeight - innerHeight)).toBe(true);
});

test("Explore condenses its information and keeps pinned stats below @mobile", async ({ page }, info) => {
  await page.setViewportSize({ width: info.project.name === "chromium-mobile" ? 390 : 1280, height: 900 });
  await stubPrecons(page, { extraRows: 40 });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const header = detail.locator(".precon-detail-header");
  await expect(header).toBeVisible();
  const full = (await header.boundingBox())!.height;
  await page.evaluate(() => window.scrollTo(0, 40));
  await expect
    .poll(() => detail.locator(".precon-detail-sticky").evaluate((el) => el.style.getPropertyValue("--condense")))
    .toBe("0.25");
  const intermediate = (await header.boundingBox())!.height;
  await page.evaluate(() => window.scrollTo(0, 200));
  await expect(detail.locator(".precon-detail-sticky")).toHaveClass(/is-condensed/);
  await expect
    .poll(() => detail.locator(".precon-detail-sticky").evaluate((el) => el.style.getPropertyValue("--condense")))
    .toBe("1");
  await expect(header.getByRole("button", { name: "Add to my decks" })).toBeEnabled();
  await expect(header.getByRole("heading", { name: "Newest Precon" })).toBeVisible();
  const compact = (await header.boundingBox())!;
  expect(intermediate).toBeLessThan(full);
  expect(intermediate).toBeGreaterThan(compact.height);
  const titleSize = await header
    .locator("#precon-detail-title")
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const detailSize = await header
    .locator(".precon-info-inline .precon-detail-meta")
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(titleSize).toBeGreaterThanOrEqual(detailSize * 1.2);
  const back = (await detail.getByRole("button", { name: "Back to Explore" }).boundingBox())!;
  const stats = (await detail.getByRole("button", { name: "Deck stats" }).boundingBox())!;
  expect(back.x).toBeLessThan(compact.x);
  expect(stats.x).toBeGreaterThan(compact.x + compact.width);
  expect(Math.abs(back.y + back.height / 2 - compact.y - compact.height / 2)).toBeLessThan(8);
  await detail.getByRole("button", { name: "Deck stats" }).click();
  const pinned = detail.locator(".deck-stats-pinned");
  await expect(pinned).toBeVisible();
  const pinBox = (await pinned.boundingBox())!;
  expect(pinBox.y).toBeGreaterThanOrEqual(compact.y + compact.height);
  expect(Math.abs(pinBox.x + pinBox.width / 2 - compact.x - compact.width / 2)).toBeLessThan(12);
  await detail.getByRole("button", { name: "Deck stats" }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(detail.locator(".precon-detail-sticky")).not.toHaveClass(/is-condensed/);
  await expect.poll(async () => Math.abs((await header.boundingBox())!.height - full)).toBeLessThanOrEqual(2);
  await expectNoHorizontalOverflow(page);
});

test("Explore sticky height changes continuously @mobile", async ({ page }, info) => {
  await page.setViewportSize({ width: info.project.name === "chromium-mobile" ? 390 : 1280, height: 900 });
  await stubPrecons(page, { extraRows: 40 });
  await page.goto("/#decks/explore/newest_precon");
  await expect(page.locator(".precon-detail-header")).toBeVisible();
  const heights: number[] = [];
  for (let y = 0; y <= 200; y += 2) {
    await page.evaluate(async (scroll) => {
      window.scrollTo(0, scroll);
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, y);
    heights.push(await page.locator(".precon-detail-sticky").evaluate((el) => el.getBoundingClientRect().height));
    await expect(page.locator("#precon-detail-title")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Add to my decks" })).toHaveCount(1);
  }
  const maxChange = Math.max(...heights.slice(1).map((height, index) => Math.abs(height - heights[index]!)));
  console.log(`${info.project.name} max consecutive height change: ${maxChange.toFixed(2)}px`);
  expect(maxChange).toBeLessThanOrEqual(25);
  expect(heights[0]!).toBeGreaterThan(heights[40]!);
  expect(heights[40]!).toBeGreaterThan(heights[100]!);
  // The bar stops shrinking at 160 px. A height can be read one frame late, so skip the first two steps after it.
  expect(Math.abs(heights[82]! - heights[100]!)).toBeLessThanOrEqual(2);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect
    .poll(async () => Math.abs((await page.locator(".precon-detail-sticky").boundingBox())!.height - heights[0]!))
    .toBeLessThanOrEqual(2);
});

test("Explore keeps the card toolbar stuck under the condensing info bar @mobile", async ({ page }, info) => {
  const width = info.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: 900 });
  await stubPrecons(page, { extraRows: 40 });
  await stubPreconCardPrintings(page);
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const sticky = detail.locator(".precon-detail-sticky");
  const toolbar = detail.locator(".deck-list-toolbar");
  await expect(toolbar).toBeVisible();
  const topbar = (await page.locator(".topbar").boundingBox())!;
  const toolbarTop = async () => (await toolbar.boundingBox())!.y;
  const stickyBottom = async () => {
    const box = (await sticky.boundingBox())!;
    return box.y + box.height;
  };

  const resting = (await toolbar.boundingBox())!;
  const atTop = resting.y;
  const toolbarControl = toolbar.locator("input").first();
  const controlGap = async () => {
    const control = (await toolbarControl.boundingBox())!;
    return control.y - (await stickyBottom());
  };
  const restingGap = await controlGap();
  await page.evaluate(() => window.scrollTo({ top: 40, behavior: "instant" }));
  await expect.poll(() => sticky.evaluate((element) => element.style.getPropertyValue("--condense"))).toBe("0.25");
  const atForty = await toolbarTop();
  await page.evaluate(() => window.scrollTo({ top: 200, behavior: "instant" }));
  await expect(sticky).toHaveClass(/is-condensed/);
  // The toolbar keeps its distance below the info box, so it needs a little more scroll to reach it.
  await page.evaluate(() => window.scrollTo({ top: 600, behavior: "instant" }));
  await expect.poll(async () => Math.abs((await toolbarTop()) - (await stickyBottom()))).toBeLessThanOrEqual(1);
  const atTwoHundred = await toolbarTop();
  await page.evaluate(() => window.scrollTo({ top: 1500, behavior: "instant" }));
  expect(await page.evaluate(() => window.scrollY)).toBe(1500);

  const stuck = (await toolbar.boundingBox())!;
  const barBottom = await stickyBottom();
  // The search box keeps the one 8px gap under the info box at rest and stuck; the
  // toolbar's opaque top padding, not a shrinking flow gap, is what moves with it.
  expect(await controlGap()).toBeLessThanOrEqual(10);
  expect(await controlGap()).toBeGreaterThan(0);
  expect(Math.abs(stuck.y - barBottom)).toBeLessThanOrEqual(1);
  expect(stuck.y).toBeGreaterThanOrEqual(topbar.y + topbar.height - 1);
  expect(stuck.y + stuck.height).toBeLessThanOrEqual(900);
  // Sticking changes only the vertical position.
  expect(Math.abs(stuck.x - resting.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(stuck.width - resting.width)).toBeLessThanOrEqual(1);
  expect(await toolbar.evaluate((element) => getComputedStyle(element).position)).toBe("sticky");
  // The transparent toolbar rail lets cards show through; the compact outcrop carries the backdrop.
  expect(
    await detail.locator(".deck-list-actions").evaluate((element) => getComputedStyle(element).backgroundColor),
  ).toBe("rgb(21, 21, 21)");
  // The info box condensing pulls the stuck toolbar up with it, with no gap or overlap.
  expect(atTop).toBeGreaterThan(atForty);
  expect(atForty).toBeGreaterThan(atTwoHundred);
  expect(Math.abs(atTwoHundred - stuck.y)).toBeLessThanOrEqual(1);
  if (width > 760) {
    const preview = detail.locator(".deck-list-preview-anchor");
    await expect(preview).toBeVisible();
    const previewBox = (await preview.boundingBox())!;
    // The preview starts beside the toolbar, in the same gap under the info box.
    expect(Math.abs(previewBox.y - barBottom)).toBeLessThanOrEqual(1);
    expect(previewBox.y).toBeLessThan(stuck.y + stuck.height);
    const previewContent = (await detail.locator(".deck-list-preview").boundingBox())!;
    expect(Math.abs(previewContent.y - barBottom - restingGap)).toBeLessThanOrEqual(1);
  }
  expectNoHorizontalOverflow(page);

  const trigger = detail.getByRole("button", { name: "Sort, filter, and group cards" });
  const panel = detail.locator("#deck-factual-controls");
  const expectPanelUnderTrigger = async () => {
    const triggerBox = (await trigger.boundingBox())!;
    const panelBox = (await panel.boundingBox())!;
    expect(triggerBox.y).toBeGreaterThanOrEqual(barBottom - 1);
    expect(panelBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height - 1);
    expect(Math.abs(panelBox.x + panelBox.width - triggerBox.x - triggerBox.width)).toBeLessThanOrEqual(2);
    expect(panelBox.x).toBeGreaterThanOrEqual(0);
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(width);
  };
  await trigger.click();
  await expectPanelUnderTrigger();
  // The popover re-places from the stuck trigger as the page scrolls.
  await page.evaluate(() => window.scrollTo({ top: 1600, behavior: "instant" }));
  expect(await page.evaluate(() => window.scrollY)).toBe(1600);
  await expectPanelUnderTrigger();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(panel).toBeVisible();
  await detail.locator("#precon-detail-title").click({ force: true });
  await expect(panel).toHaveCount(0);
  await trigger.click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("Explore lists precons newest first, opens a read-only view and keeps Back state @mobile", async ({
  page,
}, info) => {
  const width = info.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: 900 });
  await stubPrecons(page);
  await page.goto("/#decks");

  await expect(page.getByRole("tab", { name: "My decks" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".precon-tile")).toHaveCount(0);
  await page.getByRole("tab", { name: "Explore" }).click();
  const explore = page.getByRole("region", { name: "Explore" });
  await expect(explore.getByRole("heading", { name: "Explore", exact: true })).toHaveClass(/deck-visually-hidden/);
  expect(await explore.locator("h3").allTextContents()).toEqual(["Newest Set", "Middle Set", "Oldest Set"]);
  if (info.project.name !== "chromium-mobile") {
    // Each set title carries a gold hairline right under it, edge to edge of the list.
    expect(
      await explore.locator(".precon-set > h3").evaluateAll((nodes) =>
        nodes.map((node) => {
          const style = getComputedStyle(node);
          const sectionWidth = node.parentElement?.getBoundingClientRect().width ?? 0;
          const spans = node.getBoundingClientRect().width >= sectionWidth - 1;
          return `${style.borderBottomWidth} ${style.borderBottomStyle} ${style.borderBottomColor} ${spans ? "full" : "short"}`;
        }),
      ),
    ).toEqual(Array(3).fill("1px solid rgb(211, 169, 81) full"));
  }
  await expect(explore.locator(".precon-tile")).toHaveCount(3);
  const titles = () => explore.locator(".precon-tile .deck-tile-title").allTextContents();
  expect(await titles()).toEqual(["Newest Precon", "Middle Precon", "Oldest Precon"]);
  const newest = explore.getByRole("button", { name: /Newest Precon/ });
  await expect(newest).toHaveText("Newest Precon");
  await expect(newest.getByRole("img", { name: "Blue, Red" })).toBeVisible();
  await expect(newest.locator("img.deck-tile-art")).toHaveAttribute(
    "src",
    /\/api\/images\/30000000-0000-4000-8000-000000000001\/0\/normal/,
  );
  await expect(newest.locator("img.deck-tile-art")).toHaveClass(/card-crop--planeswalker/);
  await expect(newest.locator("img.deck-tile-art")).toHaveAttribute("draggable", "false");
  const oldest = explore.locator(".precon-tile").filter({ hasText: "Oldest Precon" });
  await expect(oldest.locator("img.deck-tile-art")).not.toHaveClass(/card-crop--planeswalker/);
  const middle = explore.locator(".precon-tile").filter({ hasText: "Middle Precon" });
  await expect(middle.locator(".precon-tile-placeholder")).toContainText("Middle Commander");
  await expect(middle.locator(".precon-tile-placeholder")).toHaveAttribute("aria-label", "No sourced artwork");
  await expectNoHorizontalOverflow(page);
  expect(seriousViolations((await new AxeBuilder({ page }).include(".precon-explore").analyze()).violations)).toEqual(
    [],
  );
  await capture(page, `explore-${width}.png`);

  const sort = explore.getByRole("combobox", { name: "Sort" });
  // Exercise the real keyboard path: the selected value changes and focus stays
  // on the control instead of being moved by the re-render.
  await sort.focus();
  await expect(sort).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(sort).toHaveValue("oldest");
  await expect(sort).toBeFocused();
  expect(await titles()).toEqual(["Oldest Precon", "Middle Precon", "Newest Precon"]);

  await explore.locator(".precon-tile").first().click();
  await expect(page).toHaveURL(/#decks\/explore\/oldest_precon$/);
  const detail = page.locator(".precon-detail");
  await expect(detail.getByRole("heading", { name: "Oldest Precon", exact: true })).toBeVisible();
  await expect(detail.getByText("Read-only precon.", { exact: false })).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Deck stats" })).toBeVisible();
  await detail.getByRole("button", { name: "Deck stats" }).click();
  await expect(detail.locator(".deck-stats-pinned")).toBeVisible();
  await detail.getByRole("button", { name: "Deck stats" }).click();
  await capture(page, `precon-detail-${width}.png`);
  await detail.getByRole("button", { name: /Back to Explore/ }).click();
  await expect(explore.getByRole("heading", { name: "Explore", exact: true })).toHaveClass(/deck-visually-hidden/);
  await expect(sort).toHaveValue("oldest");
  expect(await titles()).toEqual(["Oldest Precon", "Middle Precon", "Newest Precon"]);

  await sort.selectOption("newest");
  await explore.locator(".precon-tile").first().click();
  await expect(page).toHaveURL(/#decks\/explore\/newest_precon$/);
  await page.reload();
  await expect(page.locator("#precon-detail-title")).toHaveText("Newest Precon");
  await detail.getByRole("button", { name: "Stacks", exact: true }).click();
  await expect(detail.getByText("Mystery Card")).toBeVisible();
  await expect(detail.locator("img.card-stack-face")).toHaveCount(1);
  await expect(detail.locator(".card-stack-quantity-controls")).toHaveCount(0);
  await expect(detail.getByRole("button", { name: /^(Add|Remove) one / })).toHaveCount(0);
  await expect(detail.getByText("Read-only precon.", { exact: false })).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Add to my decks", exact: true })).toBeEnabled();
  // Only the card filter and the card size are inputs; an opened precon has no deck edit, add, validity or bracket controls.
  await expect(detail.locator("input:not([type='search'], [type='range'])")).toHaveCount(0);
  await expect(detail.locator(".deck-construction-search")).toHaveCount(0);
  await expect(detail.locator(".deck-entry-edit-controls")).toHaveCount(0);
  await expect(detail.locator(".deck-choose-commander")).toHaveCount(0);
  await expect(detail.locator(".deck-commander-slot")).toHaveCount(0);
  await expect(detail.locator("#deck-collection-panel")).toHaveCount(0);
  await expect(detail.locator(".deck-history-disclosure")).toHaveCount(0);
  await expect(detail.locator(".deck-validation-summary")).toHaveCount(0);
  await expect(detail.locator(".deck-validation-bracket")).toHaveCount(0);
  await expect(detail.locator(".deck-undo-toast")).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Build mode" })).toHaveCount(0);
  await expect(detail.locator("[draggable='true']")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  expect(seriousViolations((await new AxeBuilder({ page }).include(".precon-detail").analyze()).violations)).toEqual(
    [],
  );

  await detail.getByRole("button", { name: /Back to Explore/ }).click();
  await expect(explore.getByRole("heading", { name: "Explore", exact: true })).toHaveClass(/deck-visually-hidden/);

  await page.goto("/#decks/explore/unknown_precon");
  await expect(page.getByText("That precon is not available")).toBeVisible();
  await expect(page.locator(".precon-tile")).toHaveCount(3);

  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/#decks/explore");
  await expect(explore.locator(".precon-tile")).toHaveCount(3);
  await expectNoHorizontalOverflow(page);
  await explore.locator(".precon-tile").first().click();
  await expect(page.locator(".precon-detail")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("Explore searches deck and commander names locally and preserves sort @mobile", async ({ page }) => {
  await stubPrecons(page);
  await page.goto("/#decks/explore");

  const explore = page.getByRole("region", { name: "Explore" });
  const search = explore.getByRole("searchbox", { name: "Search precons by deck or commander name" });
  const sort = explore.getByRole("combobox", { name: "Sort" });
  const titles = explore.locator(".precon-tile .deck-tile-title");
  await expect(titles).toHaveCount(3);
  await sort.selectOption("oldest");

  const apiRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/") && ["fetch", "xhr"].includes(request.resourceType())) apiRequests.push(path);
  });

  await search.fill("NEWEST PRECON");
  await expect(titles).toHaveText(["Newest Precon"]);
  await expect(explore.getByRole("heading", { level: 3 })).toHaveText(["Newest Set"]);
  await search.fill("middle commander");
  await expect(titles).toHaveText(["Middle Precon"]);
  await search.fill("commander");
  await expect(titles).toHaveText(["Oldest Precon", "Middle Precon", "Newest Precon"]);
  await search.fill("Newest Set");
  await expect(explore.getByRole("status")).toHaveText("No precons match your search");
  await expect(titles).toHaveCount(0);
  await expect(search).toBeFocused();
  await search.clear();
  await expect(titles).toHaveText(["Oldest Precon", "Middle Precon", "Newest Precon"]);
  await expect(sort).toHaveValue("oldest");
  expect(apiRequests).toEqual([]);

  const results = await new AxeBuilder({ page }).include(".precon-search").analyze();
  expect(seriousViolations(results.violations)).toEqual([]);
});

test("Explore keeps the card preview below the top bar while a precon scrolls @mobile", async ({ page }, info) => {
  const mobile = info.project.name === "chromium-mobile";
  if (!mobile) await page.setViewportSize({ width: 1920, height: 1080 });
  await stubPrecons(page, { extraRows: 40 });
  await stubPreconCardPrintings(page);
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  await detail.getByRole("button", { name: "List", exact: true }).click();
  await expect(detail.locator(".deck-entry-row")).toHaveCount(43);
  const preview = detail.locator(".deck-list-preview");
  if (mobile) {
    await expect(preview).toBeHidden();
    return;
  }

  // The fixture commander has no sourced art: the preview opens on the
  // unavailable message, never the blank placeholder.
  await expect(preview.locator(".deck-list-preview-unavailable")).toContainText("Newest Commander");
  await expect(preview.locator(".deck-list-preview-unavailable")).toContainText(
    "No sourced printing preview is available for this card.",
  );
  await expect(preview).not.toContainText("The card preview will appear here.");

  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Known Card card details"]').hover();
  await expect(preview.locator(".deck-list-preview-title")).toContainText("Known Card");
  for (const top of [400, 800]) {
    await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), top);
    expect(await page.evaluate(() => window.scrollY)).toBe(top);
    await expect(preview).toBeInViewport({ ratio: 1 });
    const controlsBottom = await detail
      .locator(".precon-detail-sticky")
      .evaluate((bar) => bar.getBoundingClientRect().bottom);
    const previewTop = await preview.evaluate((rail) => rail.getBoundingClientRect().top);
    expect(previewTop).toBeGreaterThanOrEqual(controlsBottom);
  }
});

test("Explore opens a precon card's details and Back returns to the same precon", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page);
  await stubPreconCardPrintings(page);
  // The authored card is not in the card database, so the view's own read is authored too.
  await page.route("**/api/cards/printing-picker?*", (route) =>
    route.fulfill({
      json: {
        state: "resolved",
        printingCount: 1,
        faces: [
          {
            faceIndex: 0,
            name: "Known Card",
            manaCost: "{1}",
            typeLine: "Artifact",
            power: null,
            toughness: null,
            loyalty: null,
            defense: null,
            oracleText: "Fixture oracle text.",
          },
        ],
        variants: [
          {
            printingId: "30000000-0000-4000-8000-000000000010",
            canonicalName: "Known Card",
            setCode: "NEW",
            setName: "Newest Set",
            collectorNumber: "043",
            language: "en",
            finish: "nonfoil",
            eligible: true,
          },
        ],
      },
    }),
  );
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  await expect(detail.getByRole("heading", { name: "Newest Precon", exact: true })).toBeVisible();

  await detail.getByRole("button", { name: "Stacks", exact: true }).click();
  await detail.getByRole("button", { name: "View Known Card card details, quantity 98", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Known Card" });
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(
    /#decks\/explore\/newest_precon\/printing\/30000000-0000-4000-8000-000000000010\?entry=10000000-0000-4000-8000-000000000005$/,
  );

  // The card is read-only here: no deck quantity, move or printing actions.
  await expect(dialog.getByRole("button", { name: /Increase Known Card quantity/ })).toHaveCount(0);
  await expect(dialog.getByRole("group", { name: "Move card to board" })).toHaveCount(0);
  await expect(dialog.getByRole("group", { name: "Deck card editing" })).toHaveCount(0);
  await expect(dialog.getByRole("region", { name: "Rules text" })).toContainText("Fixture oracle text.");

  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(detail.getByRole("heading", { name: "Newest Precon", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#decks\/explore\/newest_precon$/);
});

test("Explore stacks flip a two-faced card without opening its details", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const printingId = "30000000-0000-4000-8000-000000000010";
  await stubPrecons(page);
  await stubPreconCardPrintings(page, { secondFacePrintingId: printingId });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  await expect(detail.getByRole("heading", { name: "Newest Precon", exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Stacks", exact: true }).click();
  const item = detail
    .locator(".card-stack-item")
    .filter({ has: page.getByRole("button", { name: /View Known Card card details/ }) })
    .first();
  const arrow = item.getByRole("button", { name: "Flip card" });
  await expect(arrow).toBeVisible({ timeout: 15_000 });
  await arrow.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(item.locator("img")).toHaveAttribute("src", new RegExp(`/api/images/${printingId}/1/`));
});

test("Explore opens on the commander and a hovered card replaces it", async ({ page }, info) => {
  test.skip(info.project.name === "chromium-mobile", "The preview rail is hidden on mobile.");
  await page.setViewportSize({ width: 1280, height: 900 });
  const commanderPrinting = previewPrintingId(40);
  await stubPrecons(page, { commanderArtPrintingId: commanderPrinting });
  await stubPreconCardPrintings(page, { names: { [commanderPrinting]: "Newest Commander" } });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  await detail.getByRole("button", { name: "List", exact: true }).click();
  const preview = detail.locator(".deck-list-preview");

  // The view opens on its commander, from the same default as a saved deck.
  await expect(preview.locator(".deck-list-preview-title")).toContainText("Newest Commander");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute("src", new RegExp(commanderPrinting));
  await expect(preview.locator(".deck-list-preview-unavailable")).toHaveCount(0);

  // Hovering another card takes the preview.
  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Known Card card details"]').hover();
  await expect(preview.locator(".deck-list-preview-title")).toContainText("Known Card");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute(
    "src",
    /\/api\/images\/30000000-0000-4000-8000-000000000010\//,
  );
});

test("Explore read-only cards open no menu and no dialog on right click", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page);
  await stubPreconCardPrintings(page);
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const menu = page.getByRole("menu");
  const dialog = page.getByRole("dialog");

  // The list row's trailing quantity is not a button: a right-click there used
  // to reach the deck library's document-level empty-space menu.
  await detail.getByRole("button", { name: "List", exact: true }).click();
  const row = detail.locator('[data-entry-id="10000000-0000-4000-8000-000000000005"]');
  const rowBox = await row.boundingBox();
  if (!rowBox) throw new Error("The precon row is not visible.");
  await page.mouse.click(rowBox.x + rowBox.width - 12, rowBox.y + rowBox.height / 2, { button: "right" });
  await expect(menu).toHaveCount(0);
  await expect(dialog).toHaveCount(0);

  // The hover preview opens no menu either.
  await detail.locator(".deck-list-preview").click({ button: "right" });
  await expect(menu).toHaveCount(0);
  await expect(dialog).toHaveCount(0);

  // A read-only stack card is a card surface too.
  await detail.getByRole("button", { name: "Stacks", exact: true }).click();
  await detail.locator(".card-stack-card").first().click({ button: "right" });
  await expect(menu).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
});

test("Explore offers deck views and a hover preview @mobile", async ({ page }) => {
  await stubPrecons(page);
  await stubPreconCardPrintings(page);
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const panel = detail.locator(".precon-detail-header");
  await expect(panel).toContainText("Newest Precon");
  await expect(panel).toContainText("Newest Set");
  await expect(panel).toContainText("February 01, 2026");
  await expect(panel).toContainText("· 100 cards");
  await expect(panel.getByRole("button", { name: "Add to my decks" })).toBeVisible();
  for (const view of ["List", "Columns", "Stacks"]) {
    await detail.getByRole("button", { name: view, exact: true }).click();
    await expect(detail.locator(".deck-entry-row").filter({ hasText: "Mystery Card" })).toBeVisible();
    await expect(detail.locator(".deck-entry-row").filter({ hasText: "Mystery Card" }).locator("img")).toHaveCount(0);
    await expect(detail.locator('[data-entry-id="10000000-0000-4000-8000-000000000005"]')).toBeVisible();
  }
  await detail.getByRole("button", { name: "List", exact: true }).click();
  const filter = detail.getByRole("searchbox", { name: "Search cards" });
  await filter.fill("Known Card");
  await expect(detail.locator(".deck-entry-row")).toHaveCount(1);
  await filter.clear();
  await expect(detail.locator(".deck-entry-row")).toHaveCount(3);
  const organize = detail.getByRole("button", { name: "Sort, filter, and group cards" });
  await organize.click();
  await expect(detail.locator("#deck-factual-controls")).toBeVisible();
  const organization = detail.locator("#deck-factual-controls");
  await expect(organization.getByRole("button", { name: "Reset" })).toBeDisabled();
  await detail.getByLabel("Sort by").selectOption("type");
  await organization.getByRole("button", { name: "Reset" }).click();
  await expect(detail.getByLabel("Sort by")).toHaveValue("name");
  await expect(organization.getByRole("button", { name: "Reset" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(organization).toHaveCount(0);
  await organize.click();
  await detail.getByLabel("Group by").selectOption("type");
  await expect(detail.locator(".deck-group-label").filter({ hasText: "Creature" })).toBeVisible();
  await detail.getByRole("button", { name: "Close", exact: true }).click();
  const tokens = detail.getByRole("button", { name: /^Tokens and extras \(1\)/ });
  await expect(tokens).toHaveAttribute("aria-expanded", "false");
  await tokens.click();
  const productToken = detail.getByRole("button", { name: "View Newest Set Beast card details" });
  await expect(productToken.getByRole("img")).toHaveAttribute("src", `/api/images/${tokenPrintingId}/0/normal`);
  await expect(detail.getByRole("button", { name: "View Treasure card details" })).toHaveCount(0);
  if (test.info().project.name === "chromium-desktop") {
    await productToken.scrollIntoViewIfNeeded();
    await capture(page, "issue-1422-precon-tokens.png");
  }
  await tokens.click();
  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Known Card card details"]').hover();
  await expect(detail.locator(".deck-list-preview-title")).toContainText("Known Card");
  const stats = detail.getByRole("button", { name: "Deck stats" });
  await stats.hover();
  await expect(detail.locator(".deck-stats-popover")).toBeVisible();
  await stats.click();
  await expect(detail.locator(".deck-stats-pinned")).toBeVisible();
  await stats.click();
  await expect(detail.locator(".deck-stats-pinned")).toHaveCount(0);
  await page.goto("/#decks/explore/middle_precon");
  await expect(detail.getByRole("heading", { name: "Middle Precon" })).toBeVisible();
  await expect(detail.getByRole("searchbox", { name: "Search cards" })).toBeVisible();
  await expect(tokens).toHaveAttribute("aria-expanded", "false");
  await tokens.click();
  await expect(detail.getByRole("button", { name: "View Treasure card details" })).toBeVisible();
  await expect(detail.getByText("Made by 1 card")).toBeVisible();
  await expect(productToken).toHaveCount(0);
});

test("Explore marks a sourced foil precon card and sheens its views and hover preview", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page, { foilCard: true, previewRows: 1 });
  await stubPreconCardPrintings(page);
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const foilRow = detail.locator('[data-entry-id="10000000-0000-4000-8000-000000000005"]');
  const plainRow = detail.locator('[data-entry-id="50000000-0000-4000-8000-000000000001"]');
  await expect(plainRow).toContainText("Preview Card 1");

  await detail.getByRole("button", { name: "List", exact: true }).click();
  await expect(foilRow.locator(".deck-foil-marker")).toHaveCount(1);
  await expect(plainRow.locator(".deck-foil-marker")).toHaveCount(0);

  await detail.getByRole("button", { name: "Columns", exact: true }).click();
  await expect(foilRow.locator(".foil-sheen-overlay")).toHaveCount(1);
  await expect(plainRow.locator(".foil-sheen-overlay")).toHaveCount(0);

  await detail.getByRole("button", { name: "Stacks", exact: true }).click();
  await expect(foilRow.locator(".foil-sheen-overlay")).toHaveCount(1);
  await expect(plainRow.locator(".foil-sheen-overlay")).toHaveCount(0);

  await detail.getByRole("button", { name: "List", exact: true }).click();
  await foilRow.locator('.deck-entry-thumbnail-button[aria-label="View Known Card card details"]').hover();
  await expect(detail.locator(".deck-list-preview-card img")).toBeVisible();
  await expect(detail.locator(".deck-list-preview-card .foil-sheen-overlay")).toHaveCount(1);
  // The sheen and its frame share the art's corner, so neither shows past the card (#1832).
  const corners = await detail
    .locator(".deck-list-preview-card")
    .evaluate((card) =>
      [card, card.querySelector("img")!, card.querySelector(".foil-sheen-overlay")!].map(
        (element) => getComputedStyle(element).borderTopRightRadius,
      ),
    );
  expect(new Set(corners)).toEqual(new Set(["7% 5%"]));
  await plainRow.locator('.deck-entry-thumbnail-button[aria-label="View Preview Card 1 card details"]').hover();
  await expect(detail.locator(".deck-list-preview-card img")).toHaveAttribute("src", new RegExp(previewPrintingId(0)));
  await expect(detail.locator(".deck-list-preview-card .foil-sheen-overlay")).toHaveCount(0);
});

test("Explore defers the preview warm-up until the rows are interactive", async ({ page }) => {
  test.setTimeout(120_000);
  const printings: string[] = [];
  const images: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/cards/printings") printings.push(request.url());
    if (url.pathname.startsWith("/api/images/")) images.push(url.pathname);
  });
  await page.addInitScript(() => {
    const queue: Array<(deadline: { didTimeout: boolean; timeRemaining: () => number }) => void> = [];
    const state = window as unknown as {
      __flushPreviewIdle: () => void;
      __autoPreviewIdle: boolean;
    };
    state.__autoPreviewIdle = false;
    window.requestIdleCallback = (
      callback: (deadline: { didTimeout: boolean; timeRemaining: () => number }) => void,
    ) => {
      if (state.__autoPreviewIdle) {
        callback({ didTimeout: false, timeRemaining: () => 50 });
        return 0;
      }
      queue.push(callback);
      return queue.length;
    };
    window.cancelIdleCallback = (handle: number) => {
      queue[handle - 1] = () => undefined;
    };
    state.__flushPreviewIdle = () => {
      for (const callback of queue.splice(0)) callback({ didTimeout: false, timeRemaining: () => 50 });
    };
  });
  await stubPrecons(page, { previewRows: 27 });
  await stubPreconCardPrintings(page, { delayMs: 120 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  await detail.getByRole("button", { name: "List", exact: true }).click();
  await expect(detail.locator(".deck-entry-row")).toHaveCount(30);
  await expect(detail.locator(".deck-entry-row").first()).toBeVisible();
  // Interactive rows and a still-queued idle slot: no preview payload request yet.
  expect(printings).toEqual([]);

  // Scroll with the pointer away from the card list before the deliberate hover.
  await page.mouse.move(0, 0);
  await detail
    .locator('.deck-entry-thumbnail-button[aria-label="View Preview Card 2 card details"]')
    .evaluate((element) => element.scrollIntoView({ block: "center" }));
  // A hover before the warm-up still sends its own request and paints.
  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Preview Card 1 card details"]').hover();
  await expect(detail.locator(".deck-list-preview-card img")).toBeVisible();
  expect(printings).toHaveLength(1);
  expect(new URL(printings[0]!).searchParams.get("printingId")).toBe(previewPrintingId(0));
  await page.mouse.move(0, 0);
  await detail
    .locator('.deck-entry-thumbnail-button[aria-label="View Preview Card 2 card details"]')
    .evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));

  // Release the idle warm-up: the rest of the printings load in two batches and
  // their images preload before the next hover.
  await page.evaluate(() => {
    const state = window as unknown as { __flushPreviewIdle: () => void; __autoPreviewIdle: boolean };
    state.__autoPreviewIdle = true;
    state.__flushPreviewIdle();
  });
  const batchCount = () => printings.filter((url) => new URL(url).searchParams.has("printingIds")).length;
  await expect.poll(batchCount, { timeout: 15_000 }).toBe(2);
  await expect
    .poll(() => images.includes(`/api/images/${previewPrintingId(1)}/0/normal`), { timeout: 15_000 })
    .toBe(true);
  await page.waitForTimeout(300);

  printings.length = 0;
  images.length = 0;
  const started = Date.now();
  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Preview Card 2 card details"]').hover();
  await page.waitForFunction(
    () => {
      const image = document.querySelector<HTMLImageElement>(".deck-list-preview-card img");
      return Boolean(image && image.complete && image.naturalWidth > 0);
    },
    undefined,
    { timeout: 10_000 },
  );
  expect(Date.now() - started).toBeLessThan(100);
  expect(printings).toEqual([]);
  expect(images).toEqual([]);
});

test("Explore stats stay below the trigger and pin inside the header @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page);
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const button = detail.getByRole("button", { name: "Deck stats" });
  const popover = detail.locator(".deck-stats-popover");
  const checkPosition = async () => {
    await expect(popover).toBeVisible();
    const triggerBox = (await button.boundingBox())!;
    const panelBox = (await popover.boundingBox())!;
    const navBox = (await page.locator(".topbar").boundingBox())!;
    expect(panelBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
    expect(panelBox.y).toBeGreaterThanOrEqual(navBox.y + navBox.height);
  };
  await button.hover();
  await checkPosition();
  await page.mouse.move(0, 0);
  await expect(popover).toHaveCount(0);
  await button.focus();
  await checkPosition();
  await button.click();
  const header = detail.locator(".precon-detail-header");
  const pinned = header.locator(".deck-stats-pinned");
  await expect(pinned).toBeVisible();
  const box = (await pinned.boundingBox())!;
  const headerBox = (await header.boundingBox())!;
  const addBox = (await header.getByRole("button", { name: "Add to my decks" }).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(headerBox.x + headerBox.width);
  if (testInfo.project.name === "chromium-mobile") expect(box.y).toBeGreaterThanOrEqual(addBox.y + addBox.height);
  else expect(box.x).toBeGreaterThanOrEqual(addBox.x + addBox.width);
});

test("Explore copies a precon to My Decks, opens it and lists it without a reload @mobile", async ({
  page,
}, testInfo) => {
  await stubPrecons(page);
  const title = `Copied Precon ${testInfo.project.name}-${Date.now().toString(36)}`;
  const commanderEntryId = "60000000-0000-4000-8000-000000000001";
  const foilEntryId = "60000000-0000-4000-8000-000000000002";
  const plainEntryId = "60000000-0000-4000-8000-000000000003";
  let copyRequests = 0;
  let createdDeckId = "";
  await page.route("**/api/precons/*/copy", async (route) => {
    copyRequests += 1;
    const health = (await (await page.request.get("/api/health")).json()) as { writeToken: string };
    const headers = {
      Origin: new URL(page.url()).origin,
      "x-mtg-tool-write-token": health.writeToken,
      "content-type": "application/json",
    };
    const created = await page.request.post("/api/decks", { headers, data: { title } });
    expect(created.ok()).toBe(true);
    const document = ((await created.json()) as { document: Record<string, unknown> }).document;
    createdDeckId = (document as { deckId: string }).deckId;
    // The copy's saved document is proven by the data/API tests; this authored
    // revision lets the browser show the exact printing and foil marker it writes.
    const version = (document as { version: Record<string, unknown> }).version;
    const updated = await page.request.post(`/api/decks/${createdDeckId}/versions`, {
      headers,
      data: {
        document: {
          ...document,
          version: {
            ...version,
            entries: [
              {
                entryId: commanderEntryId,
                board: "commander",
                quantity: 1,
                name: "Fixture Art 10",
                identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000010" },
                printing: {
                  state: "printing",
                  printingId: "30000000-0000-4000-8000-000000000010",
                  finish: { state: "any" },
                },
              },
              {
                entryId: foilEntryId,
                board: "mainboard",
                quantity: 1,
                name: "Fixture Dawn // Fixture Dusk",
                identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
                printing: {
                  state: "printing",
                  printingId: "20000000-0000-4000-8000-000000000001",
                  finish: { state: "exact", value: "foil" },
                },
              },
              {
                entryId: plainEntryId,
                board: "mainboard",
                quantity: 99,
                name: "Fixture Lore",
                identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000011" },
                printing: {
                  state: "printing",
                  printingId: "30000000-0000-4000-8000-000000000011",
                  finish: { state: "any" },
                },
              },
            ],
          },
        },
        expectedActiveVersionId: version.versionId,
      },
    });
    expect(updated.ok()).toBe(true);
    await route.fulfill({ status: 201, json: { deckId: createdDeckId, copied: 100, unresolved: 0 } });
  });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const add = detail.getByRole("button", { name: "Add to my decks", exact: true });
  await expect(add).toBeEnabled();

  const directoryReload = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/decks" && response.request().method() === "GET",
  );
  await add.click();
  await directoryReload;
  expect(copyRequests).toBe(1);
  await expect(page).toHaveURL(new RegExp(`#decks/${createdDeckId}$`));
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toBeVisible();

  const foilRow = page.locator(`[data-entry-id="${foilEntryId}"]`);
  await expect(foilRow.locator(".deck-foil-marker")).toHaveCount(1);
  await expect(foilRow.locator('[aria-label*="TST set symbol"]')).toHaveCount(1);
  const plainRow = page.locator(`[data-entry-id="${plainEntryId}"]`);
  await expect(plainRow.locator(".deck-foil-marker")).toHaveCount(0);
  await expect(plainRow.locator('[aria-label*="LORE set symbol"]')).toHaveCount(1);

  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library .deck-tile").filter({ hasText: title })).toHaveCount(1);
});

test("Explore shows a failed copy inline and re-enables Add to my decks @mobile", async ({ page }) => {
  await stubPrecons(page);
  let copyRequests = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/precons/*/copy", async (route) => {
    copyRequests += 1;
    await gate;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: 'The commander "Newest Commander" is not in the active card catalog, so this precon cannot be copied.',
      }),
    });
  });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const add = detail.getByRole("button", { name: "Add to my decks", exact: true });
  await add.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect(add).toBeDisabled();
  release();
  await expect(detail.getByRole("alert")).toContainText("Newest Commander");
  await expect(add).toBeEnabled();
  expect(copyRequests).toBe(1);
  await expect(detail.getByRole("heading", { name: "Newest Precon", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#decks\/explore\/newest_precon$/);
});

test("Explore keeps Add to my decks disabled after a definitive commander refusal @mobile", async ({ page }) => {
  await stubPrecons(page);
  let copyRequests = 0;
  await page.route("**/api/precons/*/copy", async (route) => {
    copyRequests += 1;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: 'The commander "X" is not in the active card catalog, so this precon cannot be copied.',
        code: "precon-commander-unresolved",
      }),
    });
  });
  await page.goto("/#decks/explore/newest_precon");
  const detail = page.locator(".precon-detail");
  const add = detail.getByRole("button", { name: "Add to my decks", exact: true });
  await add.click();
  await expect(detail.getByRole("alert")).toHaveText(
    'The commander "X" is not in the active card catalog, so this precon cannot be copied.',
  );
  await expect(detail.getByRole("alert")).toHaveCount(1);
  await expect(add).toBeDisabled();
  expect(copyRequests).toBe(1);
});

test("Explore shows the empty state while saved decks still work", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page, { list: [] });
  await page.goto("/#decks");

  await expect(page.getByRole("heading", { name: "Saved decks" })).toBeVisible();
  await page.getByRole("tab", { name: "Explore" }).click();
  const explore = page.getByRole("region", { name: "Explore" });
  await expect(explore.getByText("No precons available yet")).toBeVisible();
});

test("Explore failure stays inline, keeps saved decks usable and Retry recovers", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page, { failFirstList: true });
  await page.goto("/#decks");

  const explore = page.getByRole("region", { name: "Explore" });
  await expect(page.getByRole("heading", { name: "Saved decks" })).toBeVisible();
  // Saved decks exist, so Create is the "+" button; the selected tab has the brighter label.
  const create = page.getByRole("button", { name: "Create new deck" });
  await expect(create).toBeVisible();
  await expect(create).toHaveAttribute("title", "Create new deck");
  const decksTab = page.getByRole("tab", { name: "My decks" });
  const exploreTab = page.getByRole("tab", { name: "Explore" });
  await expect(decksTab).toHaveAttribute("aria-selected", "true");
  const labelColor = (tab: typeof decksTab) => tab.evaluate((node) => getComputedStyle(node).color);
  const lit = await labelColor(decksTab);
  expect(lit).not.toBe(await labelColor(exploreTab));
  await page.getByRole("tab", { name: "Explore" }).click();
  await expect(exploreTab).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => labelColor(exploreTab)).toBe(lit);
  await expect(explore.getByRole("alert")).toContainText("Precons could not be loaded.");
  await expect(explore.getByRole("button", { name: "Retry" })).toBeVisible();
  await explore.getByRole("button", { name: "Retry" }).click();
  await expect(explore.locator(".precon-tile")).toHaveCount(3);
});

test("Create is the full labelled button with no saved decks", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await stubPrecons(page, { list: [] });
  await page.route("**/api/decks", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { decks: [] } }) : route.fallback(),
  );
  await page.goto("/#decks");
  const create = page.getByRole("button", { name: "Create new deck" });
  await expect(create).toBeVisible();
  await expect(create).toHaveText("Create new deck");
  await expect(create).not.toHaveClass(/deck-create-trigger--icon/);
});

for (const width of [1280, 390]) {
  test(`Decks tab bar and Create button have no serious axe violations at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await stubPrecons(page, { list: [] });
    await page.goto("/#decks");
    await expect(page.getByRole("tablist", { name: "Deck library" })).toBeVisible();
    const results = await new AxeBuilder({ page }).include(".decks-screen").analyze();
    expect(seriousViolations(results.violations)).toEqual([]);
  });
}

test("Explore tile menu exports and adds a precon", async ({ page }) => {
  await stubPrecons(page);
  await page.route("**/api/precons/*/export?*", (route) =>
    route.fulfill({ contentType: "text/plain", body: "// COMMANDER\n1 Newest Commander\n" }),
  );
  let copies = 0;
  await page.route("**/api/precons/*/copy", (route) => {
    copies++;
    return route.fulfill({
      status: 201,
      json: { deckId: "10000000-0000-4000-8000-000000000001", copied: 100, unresolved: 0 },
    });
  });
  await page.goto("/#decks/explore");
  const tile = page.getByRole("button", { name: /Newest Precon/ });
  await tile.click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveText(["Add to My Decks", "Export", "Add commander to wishlist"]);
  await page.getByRole("menuitem", { name: "Export" }).click();
  await expect(page.getByRole("textbox", { name: "Decklist" })).toHaveValue(/Newest Commander/);
  await page.getByRole("button", { name: "Close" }).click();
  await tile.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to My Decks" }).click();
  await expect(page).toHaveURL(/#decks\/10000000-0000-4000-8000-000000000001/);
  expect(copies).toBe(1);
});

test("Explore paints cached tiles and cards while revalidating", async ({ page }) => {
  await stubPrecons(page);
  await page.goto("/#decks");
  await page.getByRole("tab", { name: "Explore" }).click();
  await expect(page.locator(".precon-tile")).toHaveCount(3);
  await page.locator(".precon-tile").first().click();
  await expect(page.locator(".precon-detail").getByText("Mystery Card")).toBeVisible();
  await page.getByRole("button", { name: "Back to Explore" }).click();
  await page.getByRole("tab", { name: "My decks" }).click();

  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/precons**", async (route) => {
    await blocked;
    await route.fallback();
  });
  await page.getByRole("tab", { name: "Explore" }).click();
  await expect(page.getByRole("tab", { name: "Explore" })).toHaveAttribute("aria-selected", "true");
  const listFrame = await page.evaluate(
    () =>
      new Promise<{ tiles: number; loading: boolean }>((resolve) =>
        requestAnimationFrame(() =>
          resolve({
            tiles: document.querySelectorAll(".precon-tile").length,
            loading: document.body.textContent?.includes("Loading precons") ?? false,
          }),
        ),
      ),
  );
  expect(listFrame).toEqual({ tiles: 3, loading: false });
  await page.locator(".precon-tile").first().dispatchEvent("click");
  await expect(page).toHaveURL(/#decks\/explore\/newest_precon$/);
  const detailFrame = await page.evaluate(
    () =>
      new Promise<{ card: boolean; loading: boolean }>((resolve) =>
        requestAnimationFrame(() =>
          resolve({
            card: document.querySelector(".precon-detail")?.textContent?.includes("Mystery Card") ?? false,
            loading: document.body.textContent?.includes("Loading precon") ?? false,
          }),
        ),
      ),
  );
  expect(detailFrame).toEqual({ card: true, loading: false });
  release();
});

test("Explore skips hover prefetch chatter and reuses cached precon reads across Back", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1600 });
  await stubPrecons(page);
  await stubPreconCardPrintings(page);
  const detailRequests: string[] = [];
  const factsRequests: string[] = [];
  const printingRequests: string[] = [];
  const tokenRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/precons\/[^/]+$/.test(path)) detailRequests.push(path);
    if (/^\/api\/precons\/[^/]+\/facts$/.test(path)) factsRequests.push(path);
    if (path === "/api/cards/printings") printingRequests.push(request.url());
    if (path === "/api/cards/deck-tokens") tokenRequests.push(request.url());
  });
  await page.goto("/#decks/explore");
  const tiles = page.locator(".precon-tile");
  await expect(tiles).toHaveCount(3);
  for (let index = 0; index < 3; index += 1) {
    const box = (await tiles.nth(index).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  }
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  expect(detailRequests).toEqual([]);
  expect(factsRequests).toEqual([]);

  await tiles.first().click();
  const detail = page.locator(".precon-detail");
  await expect(detail.getByRole("heading", { name: "Newest Precon", exact: true })).toBeVisible();
  await expect(detail.locator(".deck-entry-row").filter({ hasText: "Known Card" })).toBeVisible();
  await detail.getByRole("button", { name: "List", exact: true }).click();
  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Known Card card details"]').hover();
  await expect(detail.locator(".deck-list-preview-title")).toContainText("Known Card");
  await expect(detail.locator(".deck-list-preview-card img")).toBeVisible();
  await detail.getByRole("button", { name: "Back to Explore" }).click();
  await expect(tiles).toHaveCount(3);
  await page.mouse.move(0, 0);

  detailRequests.length = 0;
  factsRequests.length = 0;
  printingRequests.length = 0;
  await tiles.first().click();
  await expect(detail.getByRole("heading", { name: "Newest Precon", exact: true })).toBeVisible();
  await expect(detail.locator(".deck-entry-row").filter({ hasText: "Known Card" })).toBeVisible();
  await detail.getByRole("button", { name: "List", exact: true }).click();
  await detail.locator('.deck-entry-thumbnail-button[aria-label="View Known Card card details"]').hover();
  await expect(detail.locator(".deck-list-preview-title")).toContainText("Known Card");
  await expect(detail.locator(".deck-list-preview-card img")).toBeVisible();
  await page.waitForTimeout(300);
  expect(detailRequests).toEqual([]);
  expect(factsRequests).toEqual([]);
  expect(printingRequests).toEqual([]);
  expect(tokenRequests).toEqual([]);
});
