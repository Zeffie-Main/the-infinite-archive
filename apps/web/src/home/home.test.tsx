// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveCollectionDisplayPreferences } from "../collection/collection-display-preferences.js";
import { cardHash, deckHash, tradeHash, wishlistHash } from "../navigation.js";
import { formatShortDate, formatShortDateInText } from "../shared/formatting.js";
import type { CatalogMaintenance } from "../shared/types.js";
import { HomeScreen } from "./home.js";
import { clearHomeCache } from "./home-cache.js";
import { priceChangesHeading } from "./price-changes-block.js";
import { RECENT_CARDS_KEY, type RecentCard } from "./recent-cards.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (group: number, number: number) =>
  `${String(group).padStart(8, "0")}-0000-4000-8000-${String(number).padStart(12, "0")}`;
const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const dayFromToday = (offset: number) => {
  const now = new Date();
  return dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
};
const localIso = (offsetDays: number) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 12).toISOString();
};

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
let routes: Record<string, Handler>;
let requests: Array<{ path: string; method: string; signal?: AbortSignal | null }>;
let container: HTMLDivElement;
let root: Root | null;

const recent: RecentCard[] = [
  { oracleId: uuid(50, 1), printingId: uuid(51, 1), name: "Sol Ring" },
  { oracleId: uuid(50, 2), printingId: uuid(51, 2), name: "Arcane Signet" },
];

function makeRoutes(): Record<string, Handler> {
  const decks = [
    {
      deckId: uuid(1, 1),
      createdAt: localIso(-30),
      updatedAt: localIso(0),
      versionId: uuid(2, 1),
      revision: 1,
      title: "Newest deck",
      entryCount: 68,
      format: "commander-paper-multiplayer",
      playableQuantity: 100,
      commanderColors: ["W", "U"],
      commanderColorState: "known",
      artwork: { printingId: uuid(3, 1), faceIndex: -1 },
      artworkTypeLine: "Legendary Creature — Angel",
      registered: false,
      validation: null,
    },
    {
      deckId: uuid(1, 2),
      createdAt: localIso(-30),
      updatedAt: localIso(-1),
      versionId: uuid(2, 2),
      revision: 1,
      title: "Yesterday deck",
      entryCount: 97,
      format: "commander-paper-multiplayer",
      playableQuantity: 98,
      commanderColors: ["W", "U", "R"],
      commanderColorState: "known",
      artwork: { printingId: uuid(3, 2), faceIndex: -1 },
      artworkTypeLine: "Legendary Artifact — Spacecraft",
      registered: false,
      validation: null,
    },
    {
      deckId: uuid(1, 3),
      createdAt: localIso(-30),
      updatedAt: localIso(-5),
      versionId: uuid(2, 3),
      revision: 1,
      title: "Older deck",
      entryCount: 1,
      format: "commander-paper-multiplayer",
      playableQuantity: 1,
      commanderColors: ["W", "U", "B", "G"],
      commanderColorState: "known",
      artwork: { printingId: uuid(3, 3), faceIndex: -1 },
      artworkTypeLine: "Legendary Creature — Angel",
      registered: false,
      validation: null,
    },
    {
      deckId: uuid(1, 4),
      createdAt: localIso(-30),
      updatedAt: localIso(-10),
      versionId: uuid(2, 4),
      revision: 1,
      title: "Fourth deck",
      entryCount: 64,
      format: "commander-paper-multiplayer",
      playableQuantity: 100,
      commanderColors: ["R"],
      commanderColorState: "known",
      artwork: { printingId: uuid(3, 4), faceIndex: -1 },
      artworkTypeLine: "Legendary Planeswalker — Daretti",
      registered: false,
      validation: null,
    },
    {
      deckId: uuid(1, 5),
      createdAt: localIso(-30),
      updatedAt: localIso(-20),
      versionId: uuid(2, 5),
      revision: 1,
      title: "Hidden fifth deck",
      entryCount: 1,
      playableQuantity: 1,
      commanderColors: [],
      commanderColorState: "none",
      artwork: null,
      registered: false,
      validation: null,
    },
  ];
  const wishlists = [
    {
      wishlistId: uuid(5, 1),
      name: "Wishlist",
      accentColor: null,
      coverImage: null,
      revision: 50,
      createdAt: localIso(-20),
      updatedAt: localIso(-1),
      entries: 2,
      copies: 11,
      value: { currency: "USD", amount: "74.31", unknownPrices: 0 },
      fallbackImage: null,
    },
    {
      wishlistId: uuid(5, 2),
      name: "Low Budget Staples",
      accentColor: null,
      coverImage: null,
      revision: 23,
      createdAt: localIso(-20),
      updatedAt: localIso(-1),
      entries: 12,
      copies: 20,
      value: { currency: "USD", amount: "22.38", unknownPrices: 0 },
      fallbackImage: null,
    },
    {
      wishlistId: uuid(5, 3),
      name: "Empty list",
      accentColor: "#9E9E9E",
      coverImage: null,
      revision: 0,
      createdAt: localIso(-20),
      updatedAt: null,
      entries: 0,
      copies: 0,
      value: { currency: "USD", amount: "0", unknownPrices: 0 },
      fallbackImage: null,
    },
  ];
  const trades = [
    {
      id: uuid(80, 1),
      name: "Commander night",
      createdAt: localIso(-2),
      updatedAt: localIso(-1),
      revision: 2,
      giveCount: 3,
      getCount: 2,
    },
    {
      id: uuid(80, 2),
      name: "Older trade",
      createdAt: localIso(-5),
      updatedAt: localIso(-5),
      revision: 0,
      giveCount: 0,
      getCount: 0,
    },
  ];
  const none = { quantity: 0, value: "0.00" };
  return {
    "/api/decks": () => Response.json({ decks }),
    "/api/wishlists": () => Response.json({ wishlists }),
    "/api/trades": () => Response.json({ trades }),
    "/api/collection/named/collections": () =>
      Response.json({
        state: "available",
        collections: [
          {
            collectionId: uuid(60, 1),
            displayName: "Rares",
            accentColor: null,
            coverImage: null,
            kind: "manual",
            activeSnapshotId: null,
            totalLots: 1,
            totalQuantity: 3,
            currentValue: {
              state: "known",
              amount: "1000.10",
              currency: "USD",
              pricedLots: 1,
              pricedQuantity: 3,
            },
          },
          {
            collectionId: uuid(60, 2),
            displayName: "Bulk",
            accentColor: null,
            coverImage: null,
            kind: "manual",
            activeSnapshotId: null,
            totalLots: 1,
            totalQuantity: 2,
            currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
          },
        ],
      }),
    "/api/collection/named/overview-breakdown": () =>
      Response.json({
        state: "available",
        color: {
          white: none,
          blue: { quantity: 5, value: "1000.10" },
          black: none,
          red: none,
          green: none,
          multicolor: none,
          colorless: none,
          other: none,
        },
        type: {
          creature: none,
          instant: none,
          sorcery: none,
          artifact: { quantity: 5, value: "1000.10" },
          enchantment: none,
          planeswalker: none,
          land: none,
          other: none,
        },
        rarity: { mythic: none, rare: { quantity: 5, value: "1000.10" }, uncommon: none, common: none, other: none },
        weekChange: "14.20",
        registeredDecks: [],
      }),
    "/api/price-history/collection": () =>
      Response.json({
        currency: "USD",
        points: [
          { day: dayFromToday(-4), knownValue: "900.00", pricedCopies: 5, unpricedCopies: 0 },
          { day: dayFromToday(-3), knownValue: "920.00", pricedCopies: 5, unpricedCopies: 0 },
          { day: dayFromToday(-2), knownValue: "1000.10", pricedCopies: 5, unpricedCopies: 0 },
        ],
      }),
    "/api/price-history/owned-changes": () =>
      Response.json({
        asOf: dayFromToday(0),
        since: dayFromToday(-7),
        changes: [
          {
            printingId: uuid(70, 1),
            name: "The Great Henge",
            setCode: "eld",
            collectorNumber: "161",
            finish: "nonfoil",
            price: "62.72",
            change: "4.10",
          },
          {
            printingId: uuid(70, 2),
            name: "Memnite",
            setCode: "som",
            collectorNumber: "174",
            finish: "nonfoil",
            price: "18.50",
            change: "-1.90",
          },
        ],
      }),
    "/api/sets": (url) => {
      if (url.searchParams.get("direction") === "asc") {
        return Response.json({
          offset: 0,
          limit: 2,
          totalSets: 1,
          sets: [
            {
              setCode: "nau",
              setName: "Nauctis: The Sunken Realm",
              printingCount: 24,
              releasedAt: { state: "known", value: dayFromToday(30) },
            },
          ],
        });
      }
      return Response.json({
        offset: 0,
        limit: 5,
        totalSets: 6,
        sets: [
          {
            setCode: "punk",
            setName: "Prismatic Pride",
            printingCount: 20,
            releasedAt: { state: "known", value: dayFromToday(-2) },
          },
          {
            setCode: "trk",
            setName: "Star Trek",
            printingCount: 577,
            releasedAt: { state: "known", value: dayFromToday(-3) },
          },
          {
            setCode: "atrk",
            setName: "Star Trek Art Series",
            printingCount: 54,
            releasedAt: { state: "known", value: dayFromToday(-4) },
          },
          {
            setCode: "trc",
            setName: "Star Trek Commander",
            printingCount: 556,
            releasedAt: { state: "known", value: dayFromToday(-5) },
          },
          {
            setCode: "sds",
            setName: "Stardates",
            printingCount: 30,
            releasedAt: { state: "known", value: dayFromToday(-6) },
          },
          {
            setCode: "tiny",
            setName: "Too Small",
            printingCount: 15,
            releasedAt: { state: "known", value: dayFromToday(-1) },
          },
        ],
      });
    },
    "/api/catalog/status": () =>
      Response.json({
        availability: "healthy",
        active: {
          snapshotId: uuid(9, 1),
          provider: "scryfall",
          feed: "all_cards",
          providerUpdatedAt: localIso(-6),
          retrievedAt: localIso(-5),
          contentSha256: "a".repeat(64),
          distinctCardNames: 35819,
        },
        check: null,
        refresh: { state: "idle" },
      }),
    "/api/commander-profile/status": () =>
      Response.json({
        state: "available",
        active: {
          profileId: "commander-auto",
          effectiveDate: dayFromToday(-6),
          artifactSha256: "b".repeat(64),
          sources: [
            {
              kind: "scryfall-oracle-cards",
              url: "https://example.invalid/bulk-data",
              retrievedAt: localIso(-6),
              declaredEffectiveDate: dayFromToday(-6),
              contentSha256: "c".repeat(64),
            },
          ],
          bannedCardCount: 81,
          conditionalRestrictionCount: 1,
          catalogSourceSnapshotId: uuid(9, 1),
          factsSourceSnapshotId: null,
          installedAt: localIso(-5),
        },
        candidate: null,
        setup: { state: "ready" },
      }),
    "/api/system/backup/status": () => Response.json({ backup: { state: "idle" }, destinationReviewSupported: true }),
    "/api/system/backup/managed/status": () =>
      Response.json({
        supported: true,
        enrolled: true,
        destinationDirectory: "C:\\backups",
        backupLocation: "different-volume",
        automaticRetirement: true,
        lastVerifiedAt: localIso(-3),
      }),
    "/api/rule-book/status": () =>
      Response.json({
        state: "ready",
        effectiveDate: "2026-11-06",
        downloadedAt: localIso(-1),
      }),
    "/api/cards/random": () =>
      Response.json({
        match: {
          oracleId: uuid(8, 1),
          canonicalName: "Random Card",
          matchedName: "Random Card",
          matchKind: "primary",
          printingId: uuid(8, 2),
          sourceSnapshotId: uuid(9, 1),
        },
      }),
  };
}

const flush = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  });

async function renderHome(props: { catalogAvailable?: boolean; refresh?: CatalogMaintenance["refresh"] | null } = {}) {
  await act(async () => root!.render(<HomeScreen {...props} />));
  await flush();
}

beforeEach(() => {
  clearHomeCache();
  window.localStorage.clear();
  window.localStorage.setItem(RECENT_CARDS_KEY, JSON.stringify(recent));
  window.history.replaceState(null, "", "/");
  routes = makeRoutes();
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const url = new URL(path, "http://127.0.0.1");
      requests.push({ path, method: init?.method ?? "GET", signal: init?.signal });
      const handler = routes[url.pathname];
      if (!handler) return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
      return Promise.resolve(handler(url, init));
    }),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
  clearHomeCache();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const text = () => container.textContent ?? "";
const section = (name: string) => container.querySelector(`section[aria-labelledby="${name}"]`);
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
  );
const stateRows = () =>
  [...container.querySelectorAll(".home-getting-started .home-data-row")].map((row) => [
    row.querySelector("dt")?.textContent,
    row.querySelector("dd")?.textContent,
  ]);

describe("home blocks", () => {
  it("opens an unavailable recent card over Home and restores focus on Back", async () => {
    window.history.replaceState(null, "", "/#home");
    await renderHome();
    const tile = container.querySelector<HTMLAnchorElement>(".home-recent-card")!;
    tile.focus();
    await act(async () => tile.click());
    await flush();
    expect(window.location.hash).toBe("#home");
    expect(document.body.textContent).toContain("Card not found");
    const close = document.querySelector<HTMLButtonElement>('[aria-label="Close card"]')!;
    expect(close).toBeTruthy();
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    await act(async () => close.click());
    expect(back).toHaveBeenCalledOnce();
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(document.querySelector('[aria-label="Close card"]')).toBeNull();
    expect(document.activeElement).toBe(tile);
  });

  it("opens a token tile in token mode and returns focus on close", async () => {
    const tokenPrintingId = uuid(51, 9);
    const token = {
      printingId: tokenPrintingId,
      name: "Goblin Token",
      typeLine: "Token Creature — Goblin",
    };
    window.localStorage.setItem(RECENT_CARDS_KEY, JSON.stringify([token]));
    routes["/api/cards/token-printings"] = () =>
      Response.json({
        options: [
          {
            printingId: tokenPrintingId,
            name: "Goblin Token",
            typeLine: "Token Creature — Goblin",
            setCode: "tst",
            setName: "Test set",
            collectorNumber: "T1",
            lang: "en",
            faceIndex: -1,
          },
        ],
      });
    await renderHome();
    const tile = container.querySelector<HTMLButtonElement>(".home-recent-card")!;
    expect(tile.tagName).toBe("BUTTON");
    expect(tile.getAttribute("href")).toBeNull();
    expect(tile.title).toBe("Goblin Token");
    tile.focus();
    await act(async () => tile.click());
    await flush();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.getAttribute("aria-label")).toBe("Goblin Token");
    expect(dialog.textContent).not.toContain("Add to deck");
    const close = document.querySelector<HTMLButtonElement>('[aria-label="Close card"]')!;
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    await act(async () => close.click());
    expect(back).toHaveBeenCalledOnce();
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(document.querySelector('[aria-label="Close card"]')).toBeNull();
    expect(document.activeElement).toBe(tile);
  });

  it("shows each block with its data and links", async () => {
    await renderHome();
    expect(container.querySelector("#home-title")?.textContent).toBe("Home");
    expect(container.querySelector("#home-title")?.className).toContain("visually-hidden");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search cards"]')?.placeholder).toBe(
      "Search cards",
    );
    expect(button("Random card")).toBeTruthy();

    const decks = section("home-decks-title")!;
    const deckLinks = [...decks.querySelectorAll<HTMLAnchorElement>(".home-deck")];
    expect(deckLinks.map((link) => link.querySelector(".home-deck-title")?.textContent)).toEqual([
      "Newest deck",
      "Yesterday deck",
      "Older deck",
      "Fourth deck",
    ]);
    expect(deckLinks[0]!.getAttribute("href")).toBe(deckHash(uuid(1, 1)));
    expect(deckLinks[0]!.querySelector("img")?.getAttribute("src")).toBe(`/api/images/${uuid(3, 1)}/-1/normal`);
    expect(deckLinks[0]!.querySelector(".home-deck-meta")?.textContent).toBe("100 cardsToday");
    expect(deckLinks[1]!.querySelector(".home-deck-meta")?.textContent).toBe("98 cardsYesterday");
    expect(decks.textContent).not.toContain("Hidden fifth deck");
    expect(decks.querySelector(".home-link")?.getAttribute("href")).toBe("#decks");

    const recently = section("home-recent-title")!;
    const recentLinks = [...recently.querySelectorAll<HTMLAnchorElement>(".home-recent-card")];
    expect(recentLinks.map((link) => link.title)).toEqual(["Sol Ring", "Arcane Signet"]);
    expect(recentLinks.map((link) => link.querySelector("img")?.getAttribute("alt"))).toEqual([
      "Sol Ring",
      "Arcane Signet",
    ]);
    expect(recentLinks[0]!.getAttribute("href")).toBe(cardHash(uuid(50, 1), uuid(51, 1)));
    // A short list keeps the normal picture size instead of filling the row.
    expect(recently.querySelector<HTMLElement>(".home-recent-row")!.style.gridTemplateColumns).toContain("repeat(12,");

    const sets = section("home-sets-title")!;
    const setNames = [...sets.querySelectorAll(".home-set-name")].map((name) => name.textContent);
    expect(setNames).toEqual([
      "Nauctis: The Sunken Realm",
      "Prismatic Pride",
      "Star Trek",
      "Star Trek Art Series",
      "Star Trek Commander",
    ]);
    expect(sets.textContent).not.toContain("Stardates");
    expect(sets.textContent).not.toContain("Too Small");
    expect(sets.querySelector(".home-set-date--upcoming")?.textContent).toBe(formatShortDate(dayFromToday(30)));
    expect(sets.querySelector<HTMLButtonElement>("button.home-link")?.textContent).toBe("All sets");

    const prices = section("home-price-changes-title")!;
    expect(prices.querySelector("h2")?.textContent).toBe("Price changes this week");
    const rows = [...prices.querySelectorAll(".home-price-row")].map((row) => [
      row.querySelector(".home-price-name")?.textContent,
      row.querySelector(".home-price-value")?.textContent,
      row.querySelector(".home-price-change")?.textContent,
      row.querySelector(".home-price-change")?.className,
    ]);
    expect(rows).toEqual([
      ["The Great Henge", "$62.72", "+4.10", "home-price-change home-change--up"],
      ["Memnite", "$18.50", "−1.90", "home-price-change home-change--down"],
    ]);

    const collection = section("home-collection-title")!;
    expect(collection.querySelector(".home-collection-total")?.textContent).toBe("$1,000.10");
    expect(collection.querySelector(".home-collection-meta")?.textContent).toBe("5 cards+$14.20 this week");
    expect(collection.querySelectorAll(".home-collection-chart polyline")).toHaveLength(1);
    expect(collection.querySelector<HTMLAnchorElement>(".home-link")?.getAttribute("href")).toBe("#collection");

    const wishlists = section("home-wishlists-title")!;
    const wishlistRows = [...wishlists.querySelectorAll<HTMLAnchorElement>(".home-wishlist-row")];
    expect(wishlistRows.map((row) => row.querySelector(".home-wishlist-name")?.textContent)).toEqual([
      "Wishlist",
      "Low Budget Staples",
    ]);
    expect(wishlistRows[0]!.textContent).toBe("Wishlist11 cards$74.31");
    expect(wishlistRows[0]!.getAttribute("href")).toBe(wishlistHash(uuid(5, 1)));
    expect(wishlists.textContent).not.toContain("Empty list");

    const trades = section("home-trades-title")!;
    const tradeRows = [...trades.querySelectorAll<HTMLAnchorElement>(".home-trade-row")];
    expect(tradeRows.map((row) => row.querySelector(".home-wishlist-name")?.textContent)).toEqual([
      "Commander night",
      "Older trade",
    ]);
    expect(tradeRows[0]!.getAttribute("href")).toBe(tradeHash(uuid(80, 1)));
    expect(tradeRows[0]!.querySelector(".home-wishlist-count")?.textContent).toBe(formatShortDate(localIso(-1)));
    expect(trades.querySelector<HTMLAnchorElement>(".home-link")?.textContent).toBe("All trades");
    expect(trades.querySelector<HTMLAnchorElement>(".home-link")?.getAttribute("href")).toBe("#trades");

    const cardData = section("home-card-data-title")!;
    expect([...cardData.querySelectorAll(".home-data-row")].map((row) => row.textContent)).toEqual([
      `Cards and prices${formatShortDate(localIso(-6))}`,
      `Banned list${formatShortDate(dayFromToday(-6))}`,
      `Last backup${formatShortDate(localIso(-3))}`,
      `Rule book${formatShortDate("2026-11-06")}`,
    ]);
    expect(cardData.querySelector<HTMLAnchorElement>('a[href="#rule-book"]')?.textContent).toBe("Rule book");
    expect(button("Update cards")).toBeTruthy();
  });

  it("shows Rule book as Not downloaded before the rules are saved", async () => {
    routes["/api/rule-book/status"] = () => Response.json({ state: "missing" });
    await renderHome();
    const cardData = section("home-card-data-title")!;
    expect(cardData.querySelector<HTMLAnchorElement>('a[href="#rule-book"]')?.textContent).toBe("Rule book");
    expect(cardData.querySelector(".home-data-row:last-child")?.textContent).toBe("Rule bookNot downloaded");
  });

  it("shows at most five wishlists with cards", async () => {
    routes["/api/wishlists"] = () =>
      Response.json({
        wishlists: Array.from({ length: 7 }, (_, index) => ({
          wishlistId: uuid(5, index + 10),
          name: `List ${index + 1}`,
          accentColor: null,
          coverImage: null,
          revision: 1,
          createdAt: localIso(-20),
          updatedAt: localIso(-1),
          entries: 1,
          copies: index + 1,
          value: { currency: "USD", amount: `${index + 1}.00`, unknownPrices: 0 },
          fallbackImage: null,
        })),
      });
    await renderHome();
    expect(section("home-wishlists-title")?.querySelectorAll(".home-wishlist-row")).toHaveLength(5);
  });

  it("shows New trade when there are no trades, at most five when there are more", async () => {
    routes["/api/trades"] = () => Response.json({ trades: [] });
    await renderHome();
    const empty = section("home-trades-title")!;
    expect(empty.querySelector("h2")?.textContent).toBe("Trades");
    expect(empty.querySelector(".home-trade-row")).toBeNull();
    expect(empty.querySelector<HTMLAnchorElement>(".home-link")?.textContent).toBe("New trade");
    expect(empty.querySelector<HTMLAnchorElement>(".home-link")?.getAttribute("href")).toBe("#trades");
    await act(async () => root!.unmount());
    clearHomeCache();
    root = createRoot(container);
    routes["/api/trades"] = () =>
      Response.json({
        trades: Array.from({ length: 7 }, (_, index) => ({
          id: uuid(80, index + 10),
          name: `Trade ${index + 1}`,
          createdAt: localIso(-20),
          updatedAt: localIso(-index),
          revision: 1,
          giveCount: 1,
          getCount: 0,
        })),
      });
    await renderHome();
    expect(section("home-trades-title")?.querySelectorAll(".home-trade-row")).toHaveLength(5);
  });

  it("leaves out only the block whose read fails, silently", async () => {
    routes["/api/wishlists"] = () => Response.json({ error: "broke" }, { status: 500 });
    routes["/api/trades"] = () => Response.json({ error: "broke" }, { status: 500 });
    await renderHome();
    expect(section("home-wishlists-title")).toBeNull();
    expect(section("home-trades-title")).toBeNull();
    expect(section("home-decks-title")).toBeTruthy();
    expect(section("home-recent-title")).toBeTruthy();
    expect(section("home-sets-title")).toBeTruthy();
    expect(section("home-price-changes-title")).toBeTruthy();
    expect(section("home-collection-title")).toBeTruthy();
    expect(section("home-card-data-title")).toBeTruthy();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(text()).not.toContain("Unknown");
    expect(text()).not.toContain("broke");
  });

  it("shows search, Sets, Card data and the decks line with no decks, collection or viewed cards", async () => {
    window.localStorage.removeItem(RECENT_CARDS_KEY);
    routes["/api/decks"] = () => Response.json({ decks: [] });
    routes["/api/wishlists"] = () => Response.json({ wishlists: [] });
    routes["/api/collection/named/collections"] = () => Response.json({ state: "available", collections: [] });
    routes["/api/price-history/owned-changes"] = () => Response.json({ asOf: null, since: null, changes: [] });
    await renderHome();
    expect(container.querySelector(".home-search")).toBeTruthy();
    const decks = section("home-decks-title")!;
    expect(decks.textContent).toContain("No decks yet.");
    expect(
      [...decks.querySelectorAll<HTMLAnchorElement>(".home-decks-empty a")].map((link) => link.textContent),
    ).toEqual(["Make or import a deck"]);
    expect(decks.querySelector<HTMLAnchorElement>(".home-decks-empty a")?.getAttribute("href")).toBe("#decks");
    expect(section("home-sets-title")).toBeTruthy();
    expect(section("home-card-data-title")).toBeTruthy();
    expect(section("home-recent-title")).toBeNull();
    expect(section("home-price-changes-title")).toBeNull();
    expect(section("home-collection-title")).toBeNull();
    expect(section("home-wishlists-title")).toBeNull();
    expect(text()).not.toContain("Unknown");
    expect(text()).not.toContain("0 cards");
    expect(text()).not.toContain("$");
  });

  it("shows Getting started with no card database", async () => {
    await renderHome({ catalogAvailable: false });
    expect(container.querySelector("#home-title")?.textContent).toBe("Home");
    expect(container.querySelector(".home-search")).toBeNull();
    expect(container.querySelectorAll(".home-block")).toHaveLength(1);
    expect(requests).toEqual([]);
    expect(stateRows()).toEqual([
      ["Card list", "Needs a download"],
      ["Deck builder", "Comes with the card list"],
      ["Card roles and booster lists", "Downloaded later, when you're online"],
    ]);
    expect(container.textContent).not.toContain("Unpacking the card list");
    expect(container.textContent).not.toContain("Downloading the card list");
    expect(button("Choose a theme")).toBeTruthy();
    expect(button("Card updates")).toBeTruthy();
  });

  it("respects hide values: card count only, no value, chart, price changes or wishlist totals", async () => {
    saveCollectionDisplayPreferences({ hideOverviewValues: true });
    await renderHome();
    const collection = section("home-collection-title")!;
    expect(collection.textContent).toBe("CollectionBreakdown5 cards");
    expect(collection.querySelector(".home-collection-chart")).toBeNull();
    expect(section("home-price-changes-title")).toBeNull();
    expect(section("home-wishlists-title")?.textContent).not.toContain("$");
    expect(section("home-wishlists-title")?.textContent).toContain("11 cards");
    expect(text()).not.toContain("$");
    expect(requests.some((request) => request.path.startsWith("/api/price-history/owned-changes"))).toBe(false);
    expect(requests.some((request) => request.path.startsWith("/api/price-history/collection"))).toBe(false);
  });

  it("uses the real price change period in the heading", async () => {
    routes["/api/price-history/owned-changes"] = () =>
      Response.json({
        asOf: dayFromToday(0),
        since: dayFromToday(-30),
        changes: [
          {
            printingId: uuid(70, 1),
            name: "The Great Henge",
            setCode: "eld",
            collectorNumber: "161",
            finish: "nonfoil",
            price: "62.72",
            change: "4.10",
          },
        ],
      });
    await renderHome();
    expect(section("home-price-changes-title")?.querySelector("h2")?.textContent).toBe(
      `Price changes, ${formatShortDateInText(dayFromToday(-30))} to ${formatShortDateInText(dayFromToday(0))}`,
    );
    expect(priceChangesHeading(dayFromToday(0), dayFromToday(-6), dayFromToday(0))).toBe("Price changes this week");
    expect(priceChangesHeading(dayFromToday(0), dayFromToday(-8), dayFromToday(0))).toBe("Price changes this week");
    expect(priceChangesHeading(dayFromToday(0), dayFromToday(-9), dayFromToday(0))).toBe(
      `Price changes, ${formatShortDateInText(dayFromToday(-9))} to ${formatShortDateInText(dayFromToday(0))}`,
    );
  });

  it("shows the dated heading with an older asOf and at the 2 to 3 day edge", async () => {
    routes["/api/price-history/owned-changes"] = () =>
      Response.json({
        asOf: dayFromToday(-4),
        since: dayFromToday(-14),
        changes: [
          {
            printingId: uuid(70, 1),
            name: "The Great Henge",
            setCode: "eld",
            collectorNumber: "161",
            finish: "nonfoil",
            price: "62.72",
            change: "4.10",
          },
        ],
      });
    await renderHome();
    expect(section("home-price-changes-title")?.querySelector("h2")?.textContent).toBe(
      `Price changes, ${formatShortDateInText(dayFromToday(-14))} to ${formatShortDateInText(dayFromToday(-4))}`,
    );
    expect(priceChangesHeading(dayFromToday(-2), dayFromToday(-9), dayFromToday(0))).toBe("Price changes this week");
    expect(priceChangesHeading(dayFromToday(-3), dayFromToday(-10), dayFromToday(0))).toBe(
      `Price changes, ${formatShortDateInText(dayFromToday(-10))} to ${formatShortDateInText(dayFromToday(-3))}`,
    );
    expect(priceChangesHeading("not-a-date", dayFromToday(-9), dayFromToday(0))).toBe("");
  });
});

describe("home actions and reads", () => {
  it("opens Cards with the search already run", async () => {
    await renderHome();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search cards"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "Island");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const changed = vi.fn();
    window.addEventListener("hashchange", changed);
    await act(async () => {
      container
        .querySelector("form.home-search")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    window.removeEventListener("hashchange", changed);
    expect(changed).toHaveBeenCalled();
    expect(window.location.hash).toBe("#cards");
    expect(
      (window.history.state as { cardsSearch?: { query?: string; submittedQuery?: string } }).cardsSearch,
    ).toMatchObject({ searchMode: "card", query: "Island", submittedQuery: "Island" });
  });

  it("opens the card view of a random card", async () => {
    await renderHome();
    await act(async () => button("Random card")!.click());
    await flush();
    expect(window.location.hash).toBe(cardHash(uuid(8, 1), uuid(8, 2)));
  });

  it("opens a set in Cards through the saved search state", async () => {
    await renderHome();
    const first = container.querySelector<HTMLButtonElement>(".home-set-row")!;
    await act(async () => first.click());
    expect(window.location.hash).toBe("#cards");
    expect(
      (window.history.state as { cardsSearch?: { searchMode?: string; selectedSet?: { setCode?: string } } })
        .cardsSearch,
    ).toMatchObject({ searchMode: "set", selectedSet: { setCode: "nau" } });
  });

  it("opens Settings > Card updates from Update cards without starting an update", async () => {
    await renderHome();
    await act(async () => button("Update cards")!.click());
    expect(window.location.hash).toBe("#settings/card-data");
    expect(requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(requests.some((request) => request.path.includes("/api/catalog/refresh"))).toBe(false);
  });

  it("shows the last answer at once and refreshes it behind the scenes", async () => {
    await renderHome();
    expect(section("home-decks-title")?.textContent).toContain("Newest deck");
    await act(async () => root!.unmount());
    let finish: ((response: Response) => void) | undefined;
    routes["/api/decks"] = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    root = createRoot(container);
    await act(async () => root!.render(<HomeScreen catalogAvailable />));
    expect(section("home-decks-title")?.textContent).toContain("Newest deck");
    const freshDeck = {
      deckId: uuid(1, 6),
      createdAt: localIso(-1),
      updatedAt: localIso(0),
      versionId: uuid(2, 6),
      revision: 1,
      title: "Fresh deck",
      entryCount: 1,
      format: "commander-paper-multiplayer",
      playableQuantity: 1,
      commanderColors: [],
      commanderColorState: "none",
      artwork: null,
      registered: false,
      validation: null,
    };
    await act(async () => finish!(Response.json({ decks: [freshDeck] })));
    await flush();
    expect(section("home-decks-title")?.textContent).toContain("Fresh deck");
    expect(section("home-decks-title")?.textContent).not.toContain("Newest deck");
  });

  it.each<[string, CatalogMaintenance["refresh"], string, string]>([
    ["setting up", { state: "running", origin: "included" }, "Setting up…", "Comes with the card list"],
    ["download running", { state: "running" }, "Setting up…", "Comes with the card list"],
    ["included failed", { state: "failed", origin: "included" }, "Needs a download", "Comes with the card list"],
    ["download failed", { state: "failed", error: "offline" }, "Needs a download", "Comes with the card list"],
    ["ready", { state: "succeeded" }, "Ready", "Ready"],
    [
      "ready with tags only",
      {
        state: "succeeded",
        deckData: {
          state: "done",
          sources: [
            { source: "tags", status: "updated" },
            { source: "boosters", status: "updated" },
          ],
        },
      },
      "Ready",
      "Ready",
    ],
    [
      "included success without cards",
      { state: "succeeded", origin: "included", deckData: { state: "failed" } },
      "Ready",
      "Downloaded later, when you're online",
    ],
    [
      "ready with a missing cards source",
      {
        state: "succeeded",
        deckData: {
          state: "done",
          sources: [
            { source: "cards", status: "missing" },
            { source: "tags", status: "updated" },
          ],
        },
      },
      "Ready",
      "Downloaded later, when you're online",
    ],
  ])("shows the right Getting started states while %s", async (_case, refresh, cardList, deckBuilder) => {
    await renderHome({ catalogAvailable: false, refresh });
    expect(requests).toEqual([]);
    expect(stateRows()).toEqual([
      ["Card list", cardList],
      ["Deck builder", deckBuilder],
      ["Card roles and booster lists", "Downloaded later, when you're online"],
    ]);
  });

  it("keeps Getting started rows truthful while offline without data", async () => {
    await renderHome({ catalogAvailable: false, refresh: null });
    expect(requests).toEqual([]);
    expect(stateRows()).toEqual([
      ["Card list", "Needs a download"],
      ["Deck builder", "Comes with the card list"],
      ["Card roles and booster lists", "Downloaded later, when you're online"],
    ]);
    expect(container.querySelector("#home-getting-started-title")?.textContent).toBe("Getting started");
  });

  it("opens Settings at Appearance and at Card updates from Getting started", async () => {
    await renderHome({ catalogAvailable: false, refresh: null });
    await act(async () => button("Choose a theme")!.click());
    expect(window.location.hash).toBe("#settings/display");
    window.history.replaceState(null, "", "/");
    await act(async () => button("Card updates")!.click());
    expect(window.location.hash).toBe("#settings/card-data");
    expect(requests.filter((request) => request.method !== "GET")).toEqual([]);
  });

  it("aborts reads when Home is left", async () => {
    let signal: AbortSignal | null | undefined;
    routes["/api/decks"] = (_url, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    };
    await act(async () => root!.render(<HomeScreen catalogAvailable />));
    expect(signal).toBeTruthy();
    expect(signal!.aborted).toBe(false);
    await act(async () => root!.unmount());
    root = null;
    expect(signal!.aborted).toBe(true);
  });
});
