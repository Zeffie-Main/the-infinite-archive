import { expect, type Page, type Request, type Response, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

test.use({ reducedMotion: "reduce" });

type DeckRead = { startMs: number; status?: number; endMs?: number; failure?: string };
const reads = new WeakMap<Page, Record<string, DeckRead[]>>();

test.afterEach(async ({ page }, testInfo) => {
  const evidence = reads.get(page);
  if (!evidence || testInfo.status === testInfo.expectedStatus) return;
  await testInfo.attach("deck-open-network", {
    body: JSON.stringify(evidence, null, 2),
    contentType: "application/json",
  });
});

async function openStacks(page: Page, title: string) {
  const { deckId } = await seedDeck(page, title, 30, true);
  const path = `/api/decks/${deckId}`;
  const observed = new Map<Request, DeckRead>();
  const evidence: Record<string, DeckRead[]> = { document: [], versions: [] };
  // A timeout can run afterEach before the click unwinds. Keep the live record from navigation onward.
  reads.set(page, evidence);
  const start = Date.now();
  const requested = (request: Request) => {
    if (request.method() !== "GET") return;
    const url = new URL(request.url()).pathname;
    const target = url === path ? evidence.document : url === path + "/versions" ? evidence.versions : null;
    if (!target) return;
    const entry = { startMs: Date.now() - start };
    target.push(entry);
    observed.set(request, entry);
  };
  const responded = (response: Response) => {
    const entry = observed.get(response.request());
    if (entry) entry.status = response.status();
  };
  const settled = (request: Request) => {
    const entry = observed.get(request);
    if (!entry) return;
    entry.endMs = Date.now() - start;
    const failure = request.failure();
    if (failure) entry.failure = failure.errorText.match(/net::ERR_[A-Z_]+/)?.[0] ?? "failed";
  };
  page.on("request", requested);
  page.on("response", responded);
  page.on("requestfinished", settled);
  page.on("requestfailed", settled);
  try {
    await page.goto(`/#decks/${deckId}`);
    await page.getByRole("button", { name: "Build mode", exact: true }).click();
    await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
    return page.getByRole("region", { name: "Mainboard", exact: true }).locator(".card-stack-card");
  } finally {
    page.off("request", requested);
    page.off("response", responded);
    page.off("requestfinished", settled);
    page.off("requestfailed", settled);
  }
}

async function setMotion(page: Page, label: "Follow Windows" | "Always on") {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.locator("#settings-overlay");
  await dialog
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Appearance" })
    .click();
  await dialog.getByRole("radiogroup", { name: "Animations" }).getByRole("radio", { name: label }).check();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
}

test("Motion setting: reduced motion skips the stack slide by default and Always on restores it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const cards = await openStacks(page, "Motion setting");
  const next = cards.nth(2);
  const item = next.locator("xpath=ancestor::*[contains(@class,'card-stack-item')][1]");

  await expect(page.locator("html")).not.toHaveAttribute("data-motion", "always");
  await expect(item).toHaveCSS("transition-duration", "0s");
  await cards.nth(1).scrollIntoViewIfNeeded(); // hovering must not scroll, which would shift the measured y
  const rest = (await next.boundingBox())!.y;
  await cards.nth(1).hover();
  // No transition: the slide is at its final value at once, with no delay.
  await expect.poll(async () => (await next.boundingBox())!.y, { timeout: 150 }).toBeGreaterThan(rest + 50);
  await page.mouse.move(0, 0);

  await setMotion(page, "Always on");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "always");
  await expect(item).toHaveCSS("transition-duration", "0.3s");
  await page.mouse.move(0, 0);
  // Wait for the card to slide back to rest (the open strip closes with the same transition).
  await expect.poll(async () => (await next.boundingBox())!.y, { timeout: 3000 }).toBeCloseTo(rest, 0);
  const start = rest;
  await cards.nth(1).hover();
  // Sample in the page itself so the 0.2 s delay + 0.3 s slide cannot slip between slow test-runner round trips.
  const samples = await next.evaluate(async (node) => {
    const seen: number[] = [];
    const until = performance.now() + 1500;
    while (performance.now() < until) {
      seen.push(node.getBoundingClientRect().y);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return seen;
  });
  const end = Math.max(...samples);
  expect(end).toBeGreaterThan(start + 50);
  expect(samples.some((y) => y > start + 1 && y < end - 1)).toBe(true);
});
