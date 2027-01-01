import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const localDay = (offset: number) => {
  const now = new Date();
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
const isNamedCollections = (url: URL) => url.pathname === "/api/collection/named/collections";
const homeWishlistId = "55555555-5555-4555-8555-555555555555";

async function emptyHomeStore(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/decks",
    (route) => route.fulfill({ json: { decks: [] } }),
  );
  await page.route(
    (url) => url.pathname === "/api/wishlists",
    (route) => route.fulfill({ json: { wishlists: [] } }),
  );
  await page.route(isNamedCollections, (route) => route.fulfill({ json: { state: "available", collections: [] } }));
  await page.route(
    (url) => url.pathname === "/api/sets",
    (route) => {
      const direction = new URL(route.request().url()).searchParams.get("direction");
      return route.fulfill({
        json: {
          offset: 0,
          limit: 5,
          totalSets: 1,
          sets:
            direction === "asc"
              ? []
              : [
                  {
                    setCode: "tst",
                    setName: "Test Fixture Set",
                    printingCount: 20,
                    releasedAt: { state: "known", value: localDay(-1) },
                  },
                ],
        },
      });
    },
  );
}

async function homeWishlist(page: Page) {
  const wishlist = {
    wishlistId: homeWishlistId,
    name: "Home list",
    accentColor: null,
    coverImage: null,
    revision: 1,
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    entries: 1,
    copies: 2,
    value: { currency: "USD", amount: "10.00", unknownPrices: 0 },
    fallbackImage: null,
  };
  await page.route(
    (url) => url.pathname === "/api/wishlists",
    (route) => route.fulfill({ json: { wishlists: [wishlist] } }),
  );
  await page.route(
    (url) => url.pathname === `/api/wishlists/${homeWishlistId}`,
    (route) => route.fulfill({ json: { ...wishlist, items: [], printingLabels: {}, facts: [], owned: {} } }),
  );
}

test.describe("Home screen", () => {
  test("is the landing page for an empty or unknown hash, with search and the decks line @mobile", async ({ page }) => {
    await emptyHomeStore(page);
    await page.goto("/");
    await expect(page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link")).toHaveText([
      "Home",
      "Cards",
      "Collections",
      "Decks",
      "Wishlist",
      "Trades",
    ]);
    const home = page.getByRole("region", { name: "Home" });
    await expect(home.getByRole("heading", { level: 1, name: "Home" })).toHaveCount(1);
    await expect(home.locator("#home-title")).toHaveClass(/visually-hidden/);
    await expect(home.getByRole("searchbox", { name: "Search cards" })).toBeVisible();
    await expect(home.getByRole("button", { name: "Random card" })).toBeVisible();
    await expect(home.getByRole("heading", { level: 2, name: "Decks" })).toBeVisible();
    await expect(home.getByText("No decks yet.")).toBeVisible();
    await expect(home.getByRole("link", { name: "Make or import a deck" })).toHaveAttribute("href", "#decks");
    await expect(home.getByRole("heading", { level: 2, name: "Sets" })).toBeVisible();

    await page.goto("/#bogus");
    await expect(home.getByRole("heading", { level: 1, name: "Home" })).toHaveCount(1);
    await expect(home.getByRole("searchbox", { name: "Search cards" })).toBeVisible();
  });

  test("search runs in Cards and Random card opens a card view @mobile", async ({ page }) => {
    await page.goto("/");
    const search = page.getByRole("region", { name: "Home" }).getByRole("searchbox", { name: "Search cards" });
    await search.fill("Island");
    await search.press("Enter");
    await expect(page).toHaveURL(/#cards$/);
    await expect(page.locator("#catalog-search")).toHaveValue("Island");
    await expect(page.locator(".card-directory-option").first()).toBeVisible();

    await page.getByRole("link", { name: "The Infinite Archive home" }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole("region", { name: "Home" }).getByRole("button", { name: "Random card" }).click();
    await expect(page).toHaveURL(/#cards\/card\//);
    await expect(page.locator(".card-view")).toBeVisible();
  });

  test("links open their screens and the brand returns Home @mobile", async ({ page }) => {
    await emptyHomeStore(page);
    await homeWishlist(page);
    const targets: Array<{ name: string; hash: RegExp; target: (page: Page) => ReturnType<Page["locator"]> }> = [
      { name: "All decks", hash: /#decks$/, target: (page) => page.locator("#decks-title") },
      { name: "Make or import a deck", hash: /#decks$/, target: (page) => page.locator("#decks-title") },
      { name: "All sets", hash: /#cards$/, target: (page) => page.locator(".set-option").first() },
      { name: "Breakdown", hash: /#collection$/, target: (page) => page.locator(".collection-overview") },
      { name: "Test Fixture Set", hash: /#cards$/, target: (page) => page.locator("#browse-title") },
      { name: "Home list", hash: /#wishlist\/55555555/, target: (page) => page.locator(".wishlist-page") },
    ];
    for (const item of targets) {
      // An empty store has no Collection block, so give Home three cards; the page behind the link reads the real store.
      if (item.name === "Breakdown") {
        await page.unroute(isNamedCollections);
        await page.route(
          isNamedCollections,
          (route) => route.fulfill({ json: { state: "unavailable", reason: "named-collection-metadata-absent" } }),
          { times: 1 },
        );
        await page.route(
          (url) => url.pathname === "/api/collection" && url.searchParams.get("limit") === "1",
          (route) => route.fulfill({ json: { totalQuantity: 3, currentValue: { state: "known", amount: "4.50" } } }),
        );
      }
      await page.goto("/");
      const control =
        item.name === "Test Fixture Set"
          ? page.getByRole("button", { name: /Test Fixture Set/ })
          : item.name === "All sets"
            ? page.getByRole("region", { name: "Home" }).getByRole("button", { name: "All sets" })
            : item.name === "Home list"
              ? page.getByRole("link", { name: /Home list/ })
              : page.getByRole("region", { name: "Home" }).getByRole("link", { name: item.name });
      await control.click();
      await expect(page).toHaveURL(item.hash);
      await expect(item.target(page)).toBeVisible();
      await page.getByRole("link", { name: "The Infinite Archive home" }).click();
      await expect(page).toHaveURL(/\/$/);
      await expect(page.getByRole("heading", { level: 1, name: "Home" })).toHaveCount(1);
    }
  });

  test("keeps existing direct links into the Collection and a deck @mobile", async ({ page }, testInfo) => {
    await page.goto("/#collection");
    await expect(page.locator("#collection-overview-title")).toContainText("Your collections");

    const health = await (await page.request.get("/api/health")).json();
    const title = `Home deep link ${testInfo.project.name} ${Date.now()}`;
    const created = await page.request.post("/api/decks", {
      headers: { Origin: new URL(page.url()).origin, "x-mtg-tool-write-token": health.writeToken },
      data: { title },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const deckId = (await created.json()).document.deckId;
    await page.goto(`/#decks/${deckId}`);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.locator(".deck-detail-layout")).toBeVisible();
  });

  test("is keyboard operable, axe clean and motion free @mobile", async ({ page }) => {
    await emptyHomeStore(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    const home = page.getByRole("region", { name: "Home" });
    await expect(home.getByRole("heading", { level: 1, name: "Home" })).toHaveCount(1);
    const durations = await page
      .locator(".home-search input, .home-search button, .home-link, .home-set-row")
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const style = getComputedStyle(node);
          return `${style.transitionDuration} ${style.animationDuration}`;
        }),
      );
    expect(durations.length).toBeGreaterThan(0);
    expect(durations.every((value) => value === "0s 0s")).toBe(true);

    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(
      accessibility.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious"),
    ).toEqual([]);
    const dimensions = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);

    const first = home.getByRole("searchbox", { name: "Search cards" });
    let reached = false;
    for (let press = 0; press < 30 && !reached; press += 1) {
      await page.keyboard.press("Tab");
      reached = await first.evaluate((node) => node === document.activeElement);
    }
    expect(reached).toBe(true);
    await expect(first).toBeFocused();
    expect(await first.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.type("Island");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#cards$/);
    await expect(page.getByRole("heading", { name: "Search results", exact: true })).toBeVisible();
  });
});

test.describe("First-run Home", () => {
  test("shows the setup notice and Getting started rows in every first-run state", async ({ page, context }) => {
    let refresh: Record<string, unknown> = { state: "idle" };
    await page.route("**/api/health", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, catalog: null } });
    });
    await page.route("**/api/catalog/status", (route) =>
      route.fulfill({ json: { availability: undefined, active: null, check: null, refresh } }),
    );
    const states: Array<{
      refresh: Record<string, unknown>;
      title: string;
      text: string;
      button: string | null;
      cardList: string;
      deckBuilder: string;
    }> = [
      {
        refresh: { state: "running", origin: "included", startedAt: "2026-12-29T00:00:00.000Z" },
        title: "Setting up The Infinite Archive",
        text: "Unpacking the card list that came with the app. This takes about a minute and needs no internet.",
        button: null,
        cardList: "Setting up…",
        deckBuilder: "Comes with the card list",
      },
      {
        refresh: { state: "running", startedAt: "2026-12-29T00:00:00.000Z" },
        title: "Downloading the card list",
        text: "This can take a few minutes. You can leave the app open.",
        button: "Preparing…",
        cardList: "Setting up…",
        deckBuilder: "Comes with the card list",
      },
      {
        refresh: {
          state: "failed",
          origin: "included",
          startedAt: "2026-12-29T00:00:00.000Z",
          completedAt: "2026-12-29T00:00:05.000Z",
        },
        title: "Download the card list",
        text: "The card list that came with the app could not be used. Download it to get started.",
        button: "Download the card list",
        cardList: "Needs a download",
        deckBuilder: "Comes with the card list",
      },
      {
        refresh: {
          state: "failed",
          error: "offline",
          startedAt: "2026-12-29T00:00:00.000Z",
          completedAt: "2026-12-29T00:00:05.000Z",
        },
        title: "Download the card list first",
        text: "The card list could not be downloaded or set up: offline. Try again.",
        button: "Try again",
        cardList: "Needs a download",
        deckBuilder: "Comes with the card list",
      },
      {
        refresh: { state: "succeeded", startedAt: "2026-12-29T00:00:00.000Z", completedAt: "2026-12-29T00:00:05.000Z" },
        title: "Your card list is ready",
        text: "Restart The Infinite Archive to finish setting up.",
        button: null,
        cardList: "Ready",
        deckBuilder: "Ready",
      },
    ];
    for (const state of states) {
      refresh = state.refresh;
      await page.goto("/");
      const notice = page.locator(".first-run-notice");
      await expect(notice.getByRole("heading", { name: state.title, exact: true })).toBeVisible();
      await expect(notice.getByRole("status")).toHaveText(state.text);
      if (state.button) await expect(notice.getByRole("button", { name: state.button, exact: true })).toBeVisible();
      else await expect(notice.getByRole("button")).toHaveCount(0);
      const home = page.getByRole("region", { name: "Home" });
      const block = home.locator(".home-getting-started");
      await expect(block.getByRole("heading", { name: "Getting started", exact: true })).toBeVisible();
      await expect(block.locator("dt")).toHaveText(["Card list", "Deck builder", "Card roles and booster lists"]);
      await expect(block.locator("dd")).toHaveText([
        state.cardList,
        state.deckBuilder,
        "Downloaded later, when you're online",
      ]);
      await expect(block.getByRole("button", { name: "Choose a theme", exact: true })).toBeVisible();
      await expect(block.getByRole("button", { name: "Card updates", exact: true })).toBeVisible();
    }
    refresh = { state: "idle" };
    await page.goto("/");
    await page.locator(".home-getting-started").getByRole("button", { name: "Choose a theme", exact: true }).click();
    await expect(page).toHaveURL(/#settings\/display$/);
    await page.goto("/");
    await page.locator(".home-getting-started").getByRole("button", { name: "Card updates", exact: true }).click();
    await expect(page).toHaveURL(/#settings\/card-data$/);
    await page.goto("/");
    await context.setOffline(true);
    await expect(page.locator(".first-run-notice")).toContainText(
      "You're offline. Connect to the internet to download the card list.",
    );
    await expect(
      page.locator(".first-run-notice").getByRole("button", { name: "Download the card list" }),
    ).toBeDisabled();
    await context.setOffline(false);
  });
});

test.describe("Top bar", () => {
  test("dragging a tab starts no browser drag, and the tab still opens", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() =>
      window.addEventListener("dragstart", (event) => {
        document.documentElement.dataset.dragstart = event.defaultPrevented ? "stopped" : "started";
      }),
    );
    const tab = page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Collections" });
    const box = (await tab.boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 80, { steps: 6 });
    await expect(page.locator("html")).toHaveAttribute("data-dragstart", "stopped");
    expect(await page.evaluate(() => String(getSelection()))).toBe("");
    await page.mouse.up();
    await tab.click();
    await expect(page.locator(".collection-overview")).toBeVisible();
  });

  test("window controls are flush 34 px glyphs and the IA mark is an SVG", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.addInitScript(() => {
      (window as unknown as { archiveShell: unknown }).archiveShell = {
        windowControls: {
          minimise() {},
          toggleMaximise() {},
          close() {},
          onMaximisedChange: () => () => {},
        },
      };
    });
    await page.goto("/");

    const brand = page.getByRole("link", { name: "The Infinite Archive home" });
    await expect(brand).toBeVisible();
    await expect(brand.locator("svg.brand-mark .brand-mark-gems circle")).toHaveCount(5);
    await expect(brand.locator("svg.brand-mark path")).toHaveCount(1);

    const buttons = page.locator(".window-control-button");
    await expect(buttons).toHaveCount(3);
    const styles = await buttons.evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        return {
          width: box.width,
          height: box.height,
          border: style.borderTopWidth,
          radius: style.borderRadius,
          background: style.backgroundColor,
          color: style.color,
        };
      }),
    );
    for (const style of styles) {
      expect(style).toEqual({
        width: 34,
        height: 34,
        border: "0px",
        radius: "0px",
        background: "rgba(0, 0, 0, 0)",
        color: "rgb(255, 255, 255)",
      });
    }
    const inset = await page.locator(".window-controls").evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { top: box.top, right: document.documentElement.clientWidth - box.right };
    });
    expect(inset.top).toBeLessThanOrEqual(2);
    expect(Math.abs(inset.right)).toBeLessThanOrEqual(1);

    // The glyph colour is the token's, not a hard-coded white.
    await page.evaluate(() => document.documentElement.style.setProperty("--window-control-glyph", "rgb(252, 3, 7)"));
    await expect(buttons.first()).toHaveCSS("color", "rgb(252, 3, 7)");
    expect(await buttons.first().evaluate((node) => getComputedStyle(node).backgroundColor)).toBe("rgba(0, 0, 0, 0)");

    await buttons.first().hover();
    expect(await buttons.first().evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe(
      "rgba(0, 0, 0, 0)",
    );
    await buttons.last().hover();
    await expect(buttons.last()).toHaveCSS("background-color", "rgb(168, 58, 48)");

    await page.mouse.move(4, 4);
    let focused = false;
    for (let press = 0; press < 10 && !focused; press += 1) {
      await page.keyboard.press("Tab");
      focused = await page.evaluate(() => document.activeElement?.classList.contains("window-control-button") ?? false);
    }
    expect(focused).toBe(true);
    expect(
      await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement!);
        return {
          visible: document.activeElement!.matches(":focus-visible"),
          outline: style.outlineStyle,
          width: Number.parseFloat(style.outlineWidth),
          color: style.outlineColor,
        };
      }),
    ).toEqual({ visible: true, outline: "solid", width: 2, color: "rgb(252, 3, 7)" });

    // Failure case: at 1024 px the brand and primary nav do not move without the controls.
    const layout = () =>
      page.evaluate(() => {
        const position = (selector: string) => {
          const box = document.querySelector(selector)!.getBoundingClientRect();
          return [box.x, box.width];
        };
        return { brand: position(".brand"), nav: position("nav") };
      });
    const withControls = await layout();
    await page.evaluate(() => {
      document.querySelector(".window-controls")?.remove();
      document.querySelector(".topbar")?.classList.remove("topbar--window-controls");
    });
    expect(await layout()).toEqual(withControls);
  });
});
