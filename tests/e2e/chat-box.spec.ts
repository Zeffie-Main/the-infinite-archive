import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import type { DeckDocument, DeckKitBuildResult } from "../../packages/shared/src/index.js";
import { seedDeckEntries } from "./build-seed.js";

async function clearWishlists(page: Page) {
  const { writeToken } = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": writeToken };
  const { wishlists, catalogReview } = await (await page.request.get("/api/wishlists")).json();
  for (const { wishlistId, revision } of wishlists)
    await page.request.delete(`/api/wishlists/${wishlistId}`, {
      headers,
      data: { expectedRevision: revision, expectedCatalogReview: catalogReview },
    });
}

test("chat finds a fixture card, opens its card view and closes with Escape", async ({ page }) => {
  test.setTimeout(60000);
  await page.goto("/#cards");
  const launcher = page.getByRole("button", { name: "Open chat", exact: true });
  await expect(launcher).toBeVisible();
  await launcher.click();

  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  await expect(panel).toBeVisible();
  const field = panel.getByPlaceholder("Ask about your cards, or say what to change", { exact: true });
  await field.fill("Find Fixture Art 01");
  await field.press("Enter");

  const name = panel.getByRole("button", { name: "Fixture Art 01", exact: true });
  await expect(name).toBeVisible();
  await name.click();
  const cardView = page.getByRole("dialog", { name: /Fixture Art 01/ });
  await expect(cardView).toBeVisible();
  await expect(cardView.getByRole("heading", { name: /Fixture Art 01/ })).toBeVisible();
  await cardView.getByRole("button", { name: "Close card", exact: true }).click();
  await expect(cardView).toHaveCount(0);
  await expect(name).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(launcher).toBeVisible();
  await expect(launcher).toBeFocused();
});

test("chat keeps drafts and card references separate when switching conversations", async ({ page }) => {
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  const field = panel.getByRole("textbox");
  const ask = async (text: string) => {
    await field.fill(text);
    await field.press("Enter");
  };
  const first = "Compare Fixture Art 01 and Fixture Art 02";
  await ask(first);
  await expect(panel.getByText("Price comparison")).toBeVisible();
  const draft = "How many of the second one do I own?";
  await field.fill(draft);
  await panel.getByRole("button", { name: "New chat" }).press("Enter");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await expect(panel.getByText(first)).toHaveCount(0);
  await ask("How much is it?");
  await expect(panel.getByText("Which card do you mean?")).toBeVisible();
  await panel.getByRole("button", { name: "Chat options" }).click();
  await page.getByRole("menuitem", { name: /Compare Fixture Art/ }).click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(draft);
  await field.press("Enter");
  const reply = panel.locator(".chat-a").last();
  await expect(reply).toContainText(/own .*Fixture Art 02/);
  await ask("What about the first one?");
  await expect(reply).toContainText(/own .*Fixture Art 01/);
  for (const size of [
    { width: 1280, height: 600 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await expect
      .poll(() =>
        panel.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return (
            box.left >= 0 &&
            box.top >= 0 &&
            box.right <= innerWidth &&
            box.bottom <= innerHeight &&
            element.scrollWidth <= element.clientWidth
          );
        }),
      )
      .toBe(true);
  }
  const { violations } = await new AxeBuilder({ page }).include(".chat-panel").analyze();
  expect(violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);
  await page.reload();
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  await expect(panel.getByText(first)).toHaveCount(0);
  await expect(field).toHaveValue("");
});

test("chat reviews a deck swap, supports Cancel, and leaves one deck Undo", async ({ page }) => {
  const title = "Chat swap fixture";
  const { deckId } = await seedDeckEntries(page, title, [
    {
      name: "Fixture Art 01",
      quantity: 1,
      board: "mainboard",
      oracleId: "40000000-0000-4000-8000-000000000001",
      printingId: "30000000-0000-4000-8000-000000000001",
    },
  ]);
  await page.goto(`/#decks/${deckId}`);
  const deck = page.locator(".decks-screen--detail");
  const original = deck.getByText("Fixture Art 01", { exact: true });
  const replacement = deck.getByText("Fixture Art 02", { exact: true });
  await expect(original.first()).toBeVisible();
  const launcher = page.getByRole("button", { name: "Open chat", exact: true });
  await launcher.click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  const field = panel.getByPlaceholder("Ask about this deck, or say what to change", { exact: true });
  const ask = async () => {
    await field.fill("Swap Fixture Art 01 for Fixture Art 02");
    await field.press("Enter");
  };
  const confirm = panel.getByRole("button", { name: "Change deck", exact: true });
  await ask();
  await expect(panel.getByText(`Change ${title}?`, { exact: true })).toBeVisible();
  await expect(confirm).toBeVisible();
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(original.first()).toBeVisible();
  await expect(replacement).toHaveCount(0);

  await ask();
  await confirm.click();
  await expect(panel.getByText(/Done: −1 Fixture Art 01, \+1 Fixture Art 02\./)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(original).toHaveCount(0);
  await expect(replacement.first()).toBeVisible();
  await page.getByRole("button", { name: "Undo deck change", exact: true }).click();
  await expect(original.first()).toBeVisible();
  await expect(replacement).toHaveCount(0);
});

test("chat adds an authored card to a new wishlist, Undo removes it, and the wishlist opens empty", async ({
  page,
}) => {
  test.setTimeout(60000);
  await clearWishlists(page);
  await page.goto("/#wishlist");
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  await expect(panel).toBeVisible();
  const field = panel.getByPlaceholder("Ask about your cards, or say what to change", { exact: true });

  await field.fill("make a wishlist called Chat box wants");
  await field.press("Enter");
  await expect(panel.getByText("Made the wishlist Chat box wants.", { exact: true })).toBeVisible();

  await field.fill("add Fixture Art 01 to the wishlist Chat box wants");
  await field.press("Enter");
  await expect(panel.getByText(/^Added Fixture Art 01/u)).toBeVisible();
  await panel.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel.getByText("Undone.", { exact: true })).toBeVisible();

  await panel.getByRole("link", { name: "Open wishlist", exact: true }).last().click();
  await expect(page.getByRole("heading", { level: 1, name: "Chat box wants" })).toBeVisible();
  await expect(page.locator(".wishlist-page .deck-entry-row").filter({ hasText: "Fixture Art 01" })).toHaveCount(0);
  await expect(page.getByText("No cards yet.")).toBeVisible();
});

test("chat builds a described new deck, opens Build mode and leaves the cards unsaved", async ({ page }) => {
  test.setTimeout(90000);
  const commanderName = "Fixture Art 01";
  const commanderOracle = "40000000-0000-4000-8000-000000000001";
  const commanderPrinting = "30000000-0000-4000-8000-000000000001";
  const generatedOracle = "40000000-0000-4000-8000-000000000002";
  const snapshot = "50000000-0000-4000-8000-000000000001";
  const request = {
    deck: "new",
    commanders: [{ name: commanderName, oracleId: commanderOracle }],
    pool: "any",
    bracket: 2,
    maxTotal: 50,
    maxPerCard: 2,
    themes: ["dragons"],
    avoid: [],
    keep: [],
    exclude: [],
    noGos: [],
    minLands: null,
    maxLands: null,
    maxAverageManaValue: null,
    onlyTypes: [],
    leaveOutTypes: [],
    rarities: [],
    amounts: [],
  };
  const deckReadBodies: unknown[] = [];
  await page.route("**/api/deck-kit/read-request", (route) => {
    const body = route.request().postDataJSON();
    deckReadBodies.push(body);
    if (deckReadBodies.length === 1) {
      return route.fulfill({
        json: {
          status: "question",
          questions: [
            {
              message: "Which commander should the deck have?",
              choices: [],
              commanderPrompt: "Make a commander deck",
            },
          ],
        },
      });
    }
    if (deckReadBodies.length === 2) {
      return route.fulfill({
        json: {
          status: "question",
          questions: [
            {
              message: "Is $50 for the whole deck or for each card?",
              choices: [
                { label: "Whole deck", text: 'Make a commander deck with "Fixture Art 01" for $50 total' },
                { label: "Each card", text: 'Make a commander deck with "Fixture Art 01" for $50 per card' },
              ],
            },
          ],
        },
      });
    }
    return route.fulfill({ json: { status: "ready", request } });
  });
  await page.route("**/api/cards/search?*", (route) => {
    const url = new URL(route.request().url());
    const query = url.searchParams.get("q") ?? "";
    if (query.toLowerCase() !== commanderName.toLowerCase()) return route.continue();
    return route.fulfill({
      json: {
        query,
        matches: [
          {
            oracleId: commanderOracle,
            canonicalName: commanderName,
            matchedName: commanderName,
            matchKind: "primary",
            sourceSnapshotId: snapshot,
            addPrinting: {
              printingId: commanderPrinting,
              finish: "nonfoil",
              faceIndex: 0,
              imageSize: "normal",
              smallImage: false,
            },
          },
        ],
      },
    });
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

  await page.goto("/#cards");
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  const field = panel.getByPlaceholder("Ask about your cards, or say what to change", { exact: true });
  await field.fill("Make a commander deck with Fixture Art 01");
  await field.press("Enter");
  await expect(panel.getByText("Which commander should the deck have?", { exact: true })).toBeVisible();
  await field.fill("Use Fixture Art 01 as my commander");
  await field.press("Enter");
  await expect(panel.getByRole("button", { name: "Whole deck", exact: true })).toBeVisible();
  await field.fill("option 3");
  await field.press("Enter");
  await expect(panel.getByText(/Please choose one of the buttons above/)).toBeVisible();
  expect(deckReadBodies).toHaveLength(2);
  await field.fill("the first one");
  await field.press("Enter");
  await expect(
    panel.getByText("What should the deck be called? Select a name below, or type your own in the chat box.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(panel.getByRole("button", { name: "Fixture Art 01", exact: true }).last()).toBeVisible();
  expect(deckReadBodies).toEqual([
    { text: "Make a commander deck with Fixture Art 01", openDeck: false },
    { text: 'Make a commander deck with "Fixture Art 01"', openDeck: false },
    { text: 'Make a commander deck with "Fixture Art 01" for $50 total', openDeck: false },
  ]);
  await expect(panel.locator(".chat-me").last()).toHaveText("the first one");
  await panel.getByRole("button", { name: "Fixture Art 01", exact: true }).last().click();
  await expect(panel.getByText("What I understood", { exact: true })).toBeVisible();
  expect(deckReadBodies).toEqual([
    { text: "Make a commander deck with Fixture Art 01", openDeck: false },
    { text: 'Make a commander deck with "Fixture Art 01"', openDeck: false },
    { text: 'Make a commander deck with "Fixture Art 01" for $50 total', openDeck: false },
    { text: 'Make a commander deck with "Fixture Art 01" for $50 total', openDeck: false },
  ]);
  await expect(
    panel.locator(".chat-review span.chat-table-value").getByText("Fixture Art 01", { exact: true }),
  ).toBeVisible();
  await expect(panel.locator(".chat-review").getByRole("button", { name: commanderName, exact: true })).toBeVisible();
  await expect(
    panel.getByText("This makes a new deck. The cards wait in Build mode until you press Save."),
  ).toBeVisible();

  const createdResponse = page.waitForResponse(
    (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/decks",
  );
  // Creation opens Build immediately, before the test can read the new deck's facts.
  const { promise: buildReady, resolve: supplyBuild } = Promise.withResolvers<{ path: string; json: unknown }>();
  await page.route("**/api/decks/*/build", async (route) => {
    const { path, json } = await buildReady;
    expect(new URL(route.request().url()).pathname).toBe(`${path}/build`);
    await route.fulfill({ json });
  });
  await panel.getByRole("button", { name: "Build it", exact: true }).click();
  const created = (await (await createdResponse).json()) as { document: DeckDocument };
  const deckId = created.document.deckId;
  const path = `/api/decks/${deckId}`;
  await expect(
    panel.getByText(
      "Made “Fixture Art 01”. I'm building it now. The new cards wait in Build mode until you press Save.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(created.document.version.title).toBe("Fixture Art 01");
  expect(created.document.version.format).toBe("commander-paper-multiplayer");
  expect(created.document.version.entries).toHaveLength(1);
  expect(created.document.version.entries[0]).toMatchObject({ board: "commander", name: commanderName });

  const before = created.document.version;
  const generatedEntry = {
    ...before.entries[0]!,
    entryId: randomUUID(),
    board: "mainboard",
    quantity: 1,
    name: "Fixture Art 02",
    identity: { state: "known", oracleId: generatedOracle },
    printing: { state: "unlocked" },
  };
  const previousFacts = await (await page.request.get(`${path}/versions/${before.versionId}/facts`)).json();
  const facts = [...previousFacts.facts, { ...previousFacts.facts[0], entryId: generatedEntry.entryId }];
  const result: DeckKitBuildResult = {
    status: "ok",
    takes: [
      {
        id: "A",
        profile: "Balanced",
        status: "complete",
        open: ["0 eligible cards have the Badger type printed."],
        cards: [{ name: "Fixture Art 02", quantity: 1, oracleId: generatedOracle, owned: 0 }],
        bracket: { requested: 2, status: "unknown", reason: null },
        newCards: null,
      },
    ],
    pins: {
      kit: { libSha256: "sha256:kit" },
      cardData: { sha256: "sha256:cards" },
      profile: { id: "commander", version: "1", hash: "sha256:profile" },
    },
  };
  supplyBuild({ path, json: { ...result, entries: [...before.entries, generatedEntry], facts } });

  await panel.getByRole("link", { name: "Open deck", exact: true }).last().click();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(page.locator(".decks-screen--build")).toBeVisible();
  await expect(page.getByRole("button", { name: "Build mode", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "View Fixture Art 02 card details, quantity 1" })).toBeVisible();
  await expect(page.locator(".deck-action-notice")).toContainText("0 eligible cards have the Badger type printed.");
  await expect(page.getByRole("button", { name: "Apply partial deck" })).toHaveCount(0);

  const saved = (await (await page.request.get(path)).json()) as { document: DeckDocument };
  expect(saved.document.version.versionId).toBe(before.versionId);
  expect(saved.document.version.entries).toEqual(before.entries);
  expect(saved.document.version.entries).toHaveLength(1);
  expect(saved.document.version.entries[0]?.board).toBe("commander");
});

test("chat reads an unread sentence with the local AI, offers the label button and shows its review", async ({
  page,
}) => {
  test.setTimeout(60000);
  const title = "Chat local AI fixture";
  const { deckId } = await seedDeckEntries(page, title, [
    {
      name: "Fixture Art 01",
      quantity: 1,
      board: "mainboard",
      oracleId: "40000000-0000-4000-8000-000000000001",
      printingId: "30000000-0000-4000-8000-000000000001",
    },
  ]);
  await page.route("**/api/chat/local-ai", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: {
            enabled: true,
            folder: "C:\\ai",
            model: "model.gguf",
            models: ["model.gguf"],
            problem: null,
            state: "ready",
          },
        })
      : route.continue(),
  );
  await page.route("**/api/chat/local-ai/read", (route) =>
    route.fulfill({
      json: {
        action: {
          action: "add",
          card: "Fixture Art 02",
          card2: null,
          topic: null,
          where: "open",
          name: null,
          count: 2,
          view: null,
        },
      },
    }),
  );
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".decks-screen--detail")).toBeVisible();
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  const field = panel.getByPlaceholder("Ask about this deck, or say what to change", { exact: true });
  await field.fill("Toss a couple Fixture Art 02 on the pile");
  await field.press("Enter");
  await expect(panel.getByText("Did you mean this?", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Add 2 Fixture Art 02 to this list", exact: true }).click();
  await expect(panel.getByText(`Change ${title}?`, { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Change deck", exact: true })).toBeVisible();
});

test("chat sends a description through the Cards directory and applies its price bound", async ({ page }) => {
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  const field = panel.getByPlaceholder("Ask about your cards, or say what to change", { exact: true });

  await field.fill("Find green creatures Fixture Art 01");
  await field.press("Enter");
  await expect(panel.getByRole("button", { name: "Fixture Art 01", exact: true })).toBeVisible();

  await field.fill("Find green creatures Fixture Art 01 under $1");
  await field.press("Enter");
  await expect(
    panel.getByText('No card matches Green · Creature · under $1.00 · name matches "Fixture Art 01".', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole("button", { name: "Fixture Art 01", exact: true })).toHaveCount(1);
});

test("chat offers commanders for a deck wish without a build verb", async ({ page }) => {
  const request = {
    deck: "new",
    commanders: [{ name: "Fixture Art 01", oracleId: "40000000-0000-4000-8000-000000000001" }],
    pool: "any",
    bracket: 2,
    maxTotal: 75,
    maxPerCard: null,
    themes: [],
    avoid: [],
    keep: [],
    exclude: [],
    noGos: [],
    minLands: null,
    maxLands: null,
    maxAverageManaValue: null,
    onlyTypes: [],
    leaveOutTypes: [],
    rarities: [],
    amounts: [],
  };
  let deckReads = 0;
  await page.route("**/api/deck-kit/read-request", (route) => {
    deckReads += 1;
    if (deckReads === 1) {
      return route.fulfill({
        json: {
          status: "question",
          questions: [
            {
              message: "Which commander should the deck have?",
              choices: [
                { label: "Fixture Art 01", text: "Make a commander deck with Fixture Art 01 for $75" },
                { label: "Fixture Art 02", text: "Make a commander deck with Fixture Art 02 for $75" },
              ],
              commanderPrompt: "Make a commander deck",
            },
          ],
        },
      });
    }
    return route.fulfill({ json: { status: "ready", request } });
  });
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Chat", exact: true });
  const field = panel.getByPlaceholder("Ask about your cards, or say what to change", { exact: true });
  await field.fill("Fixture Art 01 deck for $75");
  await field.press("Enter");
  await expect(panel.getByRole("button", { name: "Fixture Art 01", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Fixture Art 02", exact: true })).toBeVisible();
});
