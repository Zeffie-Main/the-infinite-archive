import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import type { DeckDocument } from "../../packages/shared/src/index.js";
import { activateQuantity, openEditableList } from "./deck-actions-helpers.js";

async function seed(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken as string,
  };
  const template = (await (await page.request.get("/api/decks/10000000-0000-4000-8000-000000000001")).json())
    .document as DeckDocument;
  const directory = await (await page.request.get("/api/decks")).json();
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `Authored comparison ${randomUUID()}`, expectedCatalogReview: directory.catalogReview },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const response = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
      document: {
        ...saved.document,
        version: {
          ...saved.document.version,
          notes: "Authored notes retained",
          entries: [{ ...template.version.entries[0], entryId: randomUUID(), board: "mainboard", quantity: 2 }],
        },
      },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const current = (await response.json()).document as DeckDocument;
  await page.goto(`/#decks/${current.deckId}`);
  return { current, headers, fixture: { cardName: current.version.entries[0]!.name } };
}

const overview = async (page: Page) => (await page.request.get("/api/physical/locations")).json();

async function appendComparisonRevision(page: Page, current: DeckDocument, headers: Record<string, string>) {
  const saved = await (await page.request.get(`/api/decks/${current.deckId}`)).json();
  const response = await page.request.post(`/api/decks/${current.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: current.version.versionId,
      expectedCatalogReview: saved.catalogReview,
      document: {
        ...current,
        version: {
          ...current.version,
          title: "Authored saved comparison",
          notes: "A changed note\nwith two lines",
          entries: [
            {
              ...current.version.entries[0]!,
              quantity: 3,
              printing: {
                state: "printing",
                printingId:
                  current.version.entries[0]!.printing.state === "printing"
                    ? current.version.entries[0]!.printing.printingId
                    : "",
                finish: { state: "any" },
              },
            },
            {
              entryId: randomUUID(),
              board: "considering",
              quantity: 1,
              name: current.version.entries[0]!.name,
              identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
              printing: { state: "unlocked" },
            },
          ],
        },
      },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).document as DeckDocument;
}

test("saved version comparison preserves exact requirements, stock, focus and narrow bounds @mobile", async ({
  page,
}, info) => {
  const { current, headers } = await seed(page);
  const next = await appendComparisonRevision(page, current, headers);
  const stock = await overview(page),
    history = await (await page.request.get(`/api/decks/${current.deckId}/versions`)).json();
  const saved = await (await page.request.get(`/api/decks/${current.deckId}`)).json();
  await page.goto(`/#decks/${current.deckId}`);
  await page.reload();
  await openEditableList(page);
  await page.getByText("Version history", { exact: true }).click();
  const trigger = page.getByRole("button", { name: "Compare saved versions", exact: true });
  let writes = 0;
  page.on("request", (request) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && new URL(request.url()).pathname.startsWith("/api/"))
      writes++;
  });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Compare saved versions", exact: true });
  await expect(dialog.getByText("Added requirements", { exact: false })).toContainText("+4");
  await expect(dialog.getByText("Added requirements", { exact: false })).toContainText("−2");
  await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(3);
  await expect(dialog.getByText("Unresolved identity", { exact: false })).toBeVisible();
  await expect(dialog.getByText("Saved details", { exact: true })).toBeVisible();
  await dialog.getByText("Notes changed", { exact: true }).click();
  await expect(dialog.getByText("A changed note\nwith two lines", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Any finish/).first()).toBeVisible();
  await dialog.getByLabel("From change", { exact: true }).selectOption(next.version.versionId);
  await expect(dialog.getByText("Saved card requirements are unchanged.", { exact: true })).toBeVisible();
  await dialog.getByLabel("From change", { exact: true }).selectOption(current.version.versionId);
  await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(3);
  for (const width of info.project.name.includes("mobile") ? [320, 390] : [1280]) {
    await page.setViewportSize({ width, height: 620 });
    const bounds = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.width);
    expect((await dialog.boundingBox())!.width).toBeLessThanOrEqual(width);
  }
  expect((await new AxeBuilder({ page }).include("dialog[open]").analyze()).violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  expect(writes).toBe(0);
  expect(await overview(page)).toEqual(stock);
  expect(await (await page.request.get(`/api/decks/${current.deckId}/versions`)).json()).toEqual(history);
  expect(await (await page.request.get(`/api/decks/${current.deckId}`)).json()).toEqual(saved);
});

test("saved version comparison rejects mismatched documents and recovers when printing facts fail", async ({
  page,
}) => {
  const { current, headers } = await seed(page);
  await appendComparisonRevision(page, current, headers);
  await page.goto(`/#decks/${current.deckId}`);
  await page.reload();
  await page.getByText("Version history", { exact: true }).click();
  let wrong = true;
  await page.route(`**/api/decks/${current.deckId}/versions/${current.version.versionId}`, async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    if (wrong) body.document.version.versionId = randomUUID();
    await route.fulfill({ response, json: body });
  });
  await page.getByRole("button", { name: "Compare saved versions", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Compare saved versions", exact: true });
  await expect(dialog.getByRole("alert")).toContainText("did not match your selection");
  await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(0);
  wrong = false;
  let releaseFacts!: () => void;
  const factsGate = new Promise<void>((resolve) => {
    releaseFacts = resolve;
  });
  await page.route("**/versions/*/facts", (route) =>
    factsGate.then(() =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Authored unavailable facts" }),
      }),
    ),
  );
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(3);
  await expect(dialog.getByText("Loading printing details…", { exact: false }).first()).toBeVisible();
  await expect(dialog.getByText("Exact printing details unavailable", { exact: false })).toHaveCount(0);
  releaseFacts();
  await expect(dialog.getByText("Some printing details are unavailable.", { exact: false })).toBeVisible();
  await expect(dialog.getByText("Exact printing details unavailable", { exact: false }).first()).toBeVisible();
  await dialog.getByRole("button", { name: "Close comparison", exact: true }).click();
});

test("saved version comparison refuses stale, malformed and offline reads without writes", async ({ page }) => {
  const { current, headers } = await seed(page);
  const next = await appendComparisonRevision(page, current, headers);
  await page.reload();
  await page.getByText("Version history", { exact: true }).click();
  const saved = await (await page.request.get(`/api/decks/${current.deckId}`)).json();
  const history = await (await page.request.get(`/api/decks/${current.deckId}/versions`)).json();
  const stock = await overview(page);
  let mode: "held" | "normal" | "malformed" | "offline" = "held";
  let release!: () => void;
  let entered!: () => void;
  let settled!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const oldRequestSettled = new Promise<void>((resolve) => {
    settled = resolve;
  });
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes++;
  });
  await page.route(`**/api/decks/${current.deckId}/versions/${current.version.versionId}`, async (route) => {
    const selectedMode = mode;
    if (selectedMode === "offline") return route.abort("connectionfailed");
    const response = await route.fetch();
    if (selectedMode === "held") {
      entered();
      await held;
      // Selection changes genuinely abort this request; fulfilling an abandoned route may reject.
      await route.fulfill({ response }).catch(() => undefined);
      settled();
    } else if (selectedMode === "malformed") {
      await route.fulfill({ response, json: { document: null } });
    } else await route.fulfill({ response });
  });
  const trigger = page.getByRole("button", { name: "Compare saved versions", exact: true });
  try {
    await trigger.click();
    await requested;
    const dialog = page.getByRole("dialog", { name: "Compare saved versions", exact: true });
    await expect(dialog.getByRole("status")).toContainText("Loading saved versions");
    mode = "normal";
    await dialog.getByLabel("From change", { exact: true }).selectOption(next.version.versionId);
    await expect(dialog.locator(".deck-version-comparison-summary")).toContainText("Change 3 → 3");
    release();
    await oldRequestSettled;
    await expect(dialog.locator(".deck-version-comparison-summary")).toContainText("Change 3 → 3");
    await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(0);
    await dialog.getByLabel("To change", { exact: true }).selectOption(current.version.versionId);
    await expect(dialog.locator(".deck-version-comparison-summary")).toContainText("Change 3 → 2");
    await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(3);
    await dialog.getByRole("button", { name: "Close comparison", exact: true }).click();
    mode = "malformed";
    await trigger.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(0);
    mode = "offline";
    await dialog.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.locator(".deck-version-comparison-summary")).toHaveCount(0);
    mode = "normal";
    await dialog.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(dialog.locator(".deck-version-comparison-summary")).toContainText("Change 2 → 3");
    await dialog.getByRole("button", { name: "Close comparison", exact: true }).click();
    expect(writes).toBe(0);
    expect(await overview(page)).toEqual(stock);
    expect(await (await page.request.get(`/api/decks/${current.deckId}/versions`)).json()).toEqual(history);
    expect(await (await page.request.get(`/api/decks/${current.deckId}`)).json()).toEqual(saved);
  } finally {
    release();
  }
});

test("saved version comparison waits for the genuine pending edit acknowledgement", async ({ page }) => {
  const { current, fixture, headers } = await seed(page);
  await appendComparisonRevision(page, current, headers);
  await page.reload();
  await openEditableList(page);
  await page.getByText("Version history", { exact: true }).click();
  const trigger = page.getByRole("button", { name: "Compare saved versions", exact: true });
  await expect(trigger).toBeEnabled();
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let posts = 0;
  await page.route(`**/api/decks/${current.deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts++;
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    entered();
    await held;
    await route.fulfill({ response });
  });
  try {
    // Columns reveals the stepper on hover/focus; focus avoids the thumbnail and sticky bar.
    await activateQuantity(
      page
        .locator('section[aria-label="Mainboard"] .deck-entry-row')
        .getByRole("button", { name: `Increase ${fixture.cardName} quantity`, exact: true }),
    );
    await requested;
    await expect(trigger).toBeDisabled();
    await expect(page.getByRole("dialog", { name: "Compare saved versions", exact: true })).toHaveCount(0);
    release();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
    await expect(trigger).toBeEnabled();
    const saved = await (await page.request.get(`/api/decks/${current.deckId}`)).json();
    expect(saved.document.version.entries[0].quantity).toBe(4);
    const stock = await overview(page);
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Compare saved versions", exact: true });
    await expect(dialog.locator(".deck-version-comparison-summary")).toContainText("Change 3 → 4");
    await dialog.getByRole("button", { name: "Close comparison", exact: true }).click();
    expect(posts).toBe(1);
    expect(await overview(page)).toEqual(stock);
    expect(await (await page.request.get(`/api/decks/${current.deckId}`)).json()).toEqual(saved);
  } finally {
    release();
  }
});
