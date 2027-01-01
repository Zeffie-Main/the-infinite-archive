import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

test("sticky bar mirrors the deck details without overlap @mobile", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Sticky details ${randomUUID()}`);
  await page.route(`**/api/decks/${deckId}/bracket/refresh`, (route) =>
    route.fulfill({
      json: {
        status: "ok",
        pins: {
          kit: { libSha256: "sha256:kit" },
          cardData: { sha256: "sha256:cards" },
          profile: { id: "commander", version: "1", hash: "sha256:profile" },
        },
        bracket: {
          low: 3,
          high: 3,
          text: "3",
          levels: [],
          gameChangers: [],
          extraTurnCount: 0,
          twoCardComboCount: 0,
          sources: [],
          firm: { bracket: 3, confidence: "medium", reasons: [], unchecked: [] },
          rulesVersion: "wotc-brackets-2026-02-09",
        },
      },
    }),
  );
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const header = page.locator(".deck-validation-summary .deck-validation-line");
  const details = page.locator(".build-tabs-details");
  const name = page.locator(".build-tabs-deck-name");
  const readRow = () =>
    page.locator(".build-tabs").evaluate((row) => {
      const rect = row.getBoundingClientRect();
      const items = [...row.children].map((item) => {
        const box = item.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width, height: box.height };
      });
      return {
        height: rect.height,
        left: rect.left,
        right: rect.right,
        items,
        nameOpacity: getComputedStyle(row.querySelector(".build-tabs-deck-name")!).opacity,
        detailsOpacity: getComputedStyle(row.querySelector(".build-tabs-details")!).opacity,
        nameTransition: getComputedStyle(row.querySelector(".build-tabs-deck-name")!).transitionDuration,
        detailsTransition: getComputedStyle(row.querySelector(".build-tabs-details")!).transitionDuration,
      };
    });
  for (const width of testInfo.project.name === "chromium-mobile" ? [390] : [1280, 768]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(details).not.toHaveClass(/is-visible/);
    await expect(details).toHaveAttribute("inert", "");
    await expect(name).not.toHaveClass(/is-visible/);
    await expect
      .poll(() => page.locator(".build-tabs-deck-name").evaluate((element) => getComputedStyle(element).opacity))
      .toBe("0");
    await expect
      .poll(() => page.locator(".build-tabs-details").evaluate((element) => getComputedStyle(element).opacity))
      .toBe("0");
    const hidden = await readRow();
    expect(hidden.nameOpacity).toBe("0");
    expect(hidden.detailsOpacity).toBe("0");
    expect(hidden.nameTransition).toContain("0.15s");
    expect(hidden.detailsTransition).toContain("0.15s");
    await page.evaluate(() => window.scrollTo(0, 600));
    await expect(details).toHaveClass(/is-visible/);
    await expect(details).not.toHaveAttribute("inert", "");
    await expect(name).toHaveClass(/is-visible/);
    await expect
      .poll(() => page.locator(".build-tabs-deck-name").evaluate((element) => getComputedStyle(element).opacity))
      .toBe("1");
    await expect
      .poll(() => page.locator(".build-tabs-details").evaluate((element) => getComputedStyle(element).opacity))
      .toBe("1");
    const shown = await readRow();
    // The fading compact line reserves its space: the row and every child keep their box.
    expect(shown.height).toBe(hidden.height);
    expect(shown.left).toBe(hidden.left);
    expect(shown.right).toBe(hidden.right);
    expect(shown.items).toEqual(hidden.items);
    expect(shown.nameOpacity).toBe("1");
    expect(shown.detailsOpacity).toBe("1");
    await expect(details.locator(".deck-validation-line")).toHaveText(
      ((await header.textContent()) ?? "").replace("All changes saved", ""),
    );
    if (width === 1280) {
      const bracket = details.locator(".deck-validation-bracket");
      await expect(bracket).toBeVisible();
      await bracket.click();
      await expect(details.getByRole("group", { name: /bracket/i })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    const bounds = await page.locator(".build-tabs").evaluate((row) => {
      const rect = row.getBoundingClientRect();
      const items = [...row.children].map((item) => item.getBoundingClientRect());
      return {
        width: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        left: rect.left,
        right: rect.right,
        items: items.map(({ left, right, top, bottom }) => ({ left, right, top, bottom })),
      };
    });
    expect(bounds.width).toBeLessThanOrEqual(bounds.viewport);
    for (const item of bounds.items) {
      expect(item.left).toBeGreaterThanOrEqual(bounds.left - 1);
      expect(item.right).toBeLessThanOrEqual(bounds.right + 1);
    }
    for (let i = 1; i < bounds.items.length; i++)
      expect(bounds.items[i]!.left).toBeGreaterThanOrEqual(bounds.items[i - 1]!.right - 1);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await page.locator(".build-tabs-deck-name").evaluate((element) => getComputedStyle(element).transitionDuration),
  ).toBe("0s");
  expect(
    await page.locator(".build-tabs-details").evaluate((element) => getComputedStyle(element).transitionDuration),
  ).toBe("0s");
});
