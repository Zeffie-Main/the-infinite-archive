// @vitest-environment happy-dom
import {
  type DeckEntry,
  deckEntryIdSchema,
  oracleIdSchema,
  type PreconDetail,
  type PreconFactsResponse,
  type PreconListItem,
  printingIdSchema,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { preconCache } from "./precon-cache.js";
import { filterPrecons, PreconExplore, PreconReadOnlyView, PreconTile, commanderArtClass } from "./precon-explore.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const printingId = printingIdSchema.parse("30000000-0000-4000-8000-000000000001");

const summary: PreconListItem = {
  id: "sample_TST",
  name: "Sample Precon",
  setCode: "tst",
  setName: "Sample Set",
  releaseDate: "2026-02-01",
  commanderName: "Sample Commander",
  commanderImage: null,
  commanderTypeLine: null,
  colorIdentity: ["U", "R"],
};

it("filters by normalized deck or commander name and restores the list on clear", () => {
  const first = { ...summary, name: "Éowyn's Riders", commanderName: null };
  const second = { ...summary, id: "another_TST", commanderName: "Áragorn, the Uniter" };
  const precons = [first, second];

  expect(filterPrecons(precons, " EOWYN ")).toEqual([first]);
  expect(filterPrecons(precons, "ARAGORN THE")).toEqual([second]);
  expect(filterPrecons(precons, "Sample Set")).toEqual([]);
  expect(filterPrecons(precons, "")).toEqual(precons);
});

const detail: PreconDetail = {
  ...summary,
  commanderImage: { printingId, faceIndex: 0 },
  type: "Commander Deck",
  cardCount: 100,
  tokens: [],
  commanders: [
    {
      name: "Sample Commander",
      setCode: "tst",
      number: "001",
      count: 1,
      scryfallId: null,
      identity: "unknown",
    },
  ],
  mainBoard: [
    {
      name: "Mystery Card",
      setCode: "tst",
      number: "042",
      count: 1,
      scryfallId: null,
      identity: "unknown",
    },
    {
      name: "Known Card",
      setCode: "tst",
      number: "043",
      count: 98,
      scryfallId: "30000000-0000-4000-8000-000000000002",
      identity: "known",
      printingId: "30000000-0000-4000-8000-000000000002",
      oracleId: null,
    },
  ],
};

describe("Explore precon presentation", () => {
  it.each([true, false])(
    "uses product tokens when supplied (%s), otherwise uses the facts tokens",
    async (hasProductTokens) => {
      const oracleId = oracleIdSchema.parse("20000000-0000-4000-8000-000000000004");
      const maker: DeckEntry = {
        entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000004"),
        board: "mainboard",
        quantity: 1,
        name: "Treasure Maker",
        identity: { state: "known", oracleId },
        printing: { state: "unlocked" },
      };
      const beast = {
        relatedScryfallId: printingId,
        name: "Product Beast",
        typeLine: "Token Creature — Beast",
        printingResolved: true,
      };
      const treasure = {
        relatedScryfallId: "30000000-0000-4000-8000-000000000003",
        name: "Generic Treasure",
        typeLine: "Token Artifact — Treasure",
        creators: [{ oracleId, name: maker.name }],
      };
      const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({ tokens: [] }));
      vi.stubGlobal("fetch", fetchMock);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <PreconReadOnlyView
              precon={{ ...detail, tokens: hasProductTokens ? [beast] : [] }}
              facts={{
                state: "ready",
                data: { entries: [maker], facts: [], tokens: hasProductTokens ? [] : [treasure] },
              }}
              onBack={() => {}}
              writeToken="fixture-token"
            />,
          );
        });
        const requests = fetchMock.mock.calls
          .map(([input]) => String(input))
          .filter((url) => url.startsWith("/api/cards/deck-tokens"));
        expect(requests).toEqual([]);
        const toggle = container.querySelector<HTMLButtonElement>(".deck-tokens-toggle");
        expect(toggle?.textContent).toBe("Tokens and extras (1)");
        if (toggle?.getAttribute("aria-expanded") === "false") await act(async () => toggle.click());
        expect([...container.querySelectorAll(".build-token-placeholder")].map((token) => token.textContent)).toEqual([
          hasProductTokens ? beast.name : treasure.name,
        ]);
        await act(async () => toggle?.click());
      } finally {
        await act(async () => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      }
    },
  );

  it("shows the commander-name artwork placeholder when the precon has no image", () => {
    const html = renderToString(<PreconTile precon={summary} onOpen={() => {}} />).replace(/<!-- -->/g, "");

    expect(html).toContain("No sourced artwork");
    expect(html).toContain("Sample Commander");
    expect(html).toContain("Sample Precon");
    expect(html).not.toContain("deck-tile-art");
  });

  it("shows only the deck name and colours on an artwork tile and keeps metadata in the detail header", () => {
    const precon = { ...detail, marketPriceUsd: 182.4 };
    const container = document.createElement("div");
    container.innerHTML = renderToString(<PreconTile precon={precon} onOpen={() => {}} />);
    const tile = container.querySelector(".precon-tile");
    expect(tile?.textContent).toBe("Sample Precon");
    expect(tile?.querySelector(".commander-colors")?.getAttribute("aria-label")).toBe("Blue, Red");
    container.innerHTML = renderToString(
      <PreconReadOnlyView precon={precon} facts={{ state: "loading" }} onBack={() => {}} writeToken="fixture-token" />,
    );
    expect(container.querySelector(".precon-detail-meta")?.textContent).toBe(
      "Sample Set · February 01, 2026 · $182.40 · 100 cards",
    );
  });

  it("crops only a known planeswalker commander's art further down the card", () => {
    expect(commanderArtClass("Legendary Planeswalker — Sample")).toBe(
      "deck-tile-art card-crop card-crop--planeswalker",
    );
    expect(commanderArtClass("Legendary Creature — Sample")).toBe("deck-tile-art");
    expect(commanderArtClass(null)).toBe("deck-tile-art");

    const html = (typeLine: string | null) =>
      renderToString(<PreconTile precon={{ ...detail, commanderTypeLine: typeLine }} onOpen={() => {}} />);
    expect(html("Legendary Planeswalker — Sample")).toContain("card-crop--planeswalker");
    expect(html("Legendary Creature — Sample")).not.toContain("card-crop--planeswalker");
    expect(html(null)).not.toContain("card-crop--planeswalker");
  });

  it("renders the detail's rows while facts load and keeps unknown printings visible", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(
      <PreconReadOnlyView precon={detail} facts={{ state: "loading" }} onBack={() => {}} writeToken="fixture-token" />,
    ).replace(/<!-- -->/g, "");
    const html = container.innerHTML;

    expect(html).not.toContain("Read-only precon.");
    expect(html).toContain("Sample Set");
    expect(html).toContain("February 01, 2026");
    expect(html).toContain("Loading card facts");
    expect(html).toContain("Back to Explore");
    expect(html).toContain("Add to my decks");
    expect([...container.querySelectorAll(".deck-entry-name")].map((name) => name.textContent)).toEqual([
      "Sample Commander",
      "Mystery Card",
      "Known Card",
    ]);
    expect(container.querySelectorAll(".deck-entry-thumbnail img")).toHaveLength(0);
    expect(html).not.toContain("<input");
    expect(html).not.toContain("draggable");
    expect(html).not.toContain("Decrease");
    expect(html).not.toContain("Increase");
    expect(html).not.toContain("Delete");
  });

  it("opens a known card with the precon's navigable items and its index", async () => {
    const oracleA = oracleIdSchema.parse("20000000-0000-4000-8000-000000000002");
    const oracleB = oracleIdSchema.parse("20000000-0000-4000-8000-000000000003");
    const unknownEntry: DeckEntry = {
      entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
      board: "commander",
      quantity: 1,
      name: "Unknown Commander",
      identity: {
        state: "unknown",
        unresolvedId: unresolvedDeckIdentityIdSchema.parse("30000000-0000-4000-8000-000000000001"),
        reason: "unresolved",
      },
      printing: { state: "unlocked" },
    };
    const knownA: DeckEntry = {
      entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000002"),
      board: "mainboard",
      quantity: 1,
      name: "Known Card A",
      identity: { state: "known", oracleId: oracleA },
      printing: { state: "unlocked" },
    };
    const knownB: DeckEntry = {
      entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000003"),
      board: "mainboard",
      quantity: 2,
      name: "Known Card B",
      identity: { state: "known", oracleId: oracleB },
      printing: { state: "unlocked" },
    };
    const facts: PreconFactsResponse = { entries: [unknownEntry, knownA, knownB], facts: [], tokens: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ tokens: [] })),
    );
    const onOpenCard = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <PreconReadOnlyView
            precon={detail}
            facts={{ state: "ready", data: facts }}
            onBack={() => {}}
            writeToken="fixture-token"
            onOpenCard={onOpenCard}
          />,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container.textContent).toContain("Known Card B");
      expect(container.querySelector(".deck-browse-search input")).not.toBeNull();
      expect(container.querySelector(".view-switch button[aria-pressed='true']")).not.toBeNull();
      expect(container.querySelector(".deck-organization-trigger")).not.toBeNull();
      expect(container.querySelector(".deck-construction-search")).toBeNull();
      expect(container.querySelector(".deck-entry-edit-controls")).toBeNull();
      expect(container.querySelector(".deck-choose-commander")).toBeNull();
      expect(container.querySelector(".deck-history-disclosure")).toBeNull();

      const knownButton = container.querySelector<HTMLButtonElement>('[aria-label="View Known Card B card details"]');
      expect(knownButton).not.toBeNull();
      await act(async () => knownButton?.click());
      expect(onOpenCard).toHaveBeenCalledWith(
        { oracleId: oracleB },
        [
          {
            entryId: knownA.entryId,
            name: knownA.name,
            quantity: 1,
            board: "mainboard",
            printingLocked: false,
            editable: false,
            oracleId: oracleA,
          },
          {
            entryId: knownB.entryId,
            name: knownB.name,
            quantity: 2,
            board: "mainboard",
            printingLocked: false,
            editable: false,
            oracleId: oracleB,
          },
        ],
        1,
      );

      onOpenCard.mockClear();
      const unknownButton = container.querySelector<HTMLButtonElement>(
        '[aria-label="View Unknown Commander card details, quantity 1"]',
      );
      await act(async () => unknownButton?.click());
      expect(onOpenCard).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});

const unknownFact = { state: "unknown", reason: "not-in-source" } as const;

function printingBody(id: string) {
  return {
    state: "resolved",
    card: { canonicalName: "Known Card", resolvedPrintingId: id },
    filters: {
      comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
      asOf: "2026-02-01T00:00:00.000Z",
    },
    variants: [
      {
        printingId: id,
        canonicalName: "Known Card",
        printedName: "Known Card",
        setCode: "TST",
        setName: "Sample Set",
        collectorNumber: "043",
        language: "en",
        releasedAt: { state: "known", value: "2026-02-01" },
        rarity: { state: "known", value: "rare" },
        games: ["paper"],
        finish: "nonfoil",
        eligible: true,
        exclusionReasons: [],
        observations: [],
        images: [],
        textFaces: [
          {
            faceIndex: 0,
            oracleText: { state: "known", value: "Fixture oracle text." },
            printedText: unknownFact,
            flavorText: unknownFact,
            oracleSource: { state: "known", value: printingId },
            printingSource: { state: "known", value: printingId },
          },
        ],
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
}

const hoverEntry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000011"),
  board: "mainboard",
  quantity: 1,
  name: "Known Card",
  identity: { state: "known", oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000011") },
  printing: { state: "unlocked" },
};

const hoverFacts: PreconFactsResponse = {
  entries: [hoverEntry],
  facts: [
    {
      entryId: hoverEntry.entryId,
      manaValue: { state: "known", value: 3 },
      type: { state: "known", value: "Creature" },
      colors: { state: "unknown", reason: "unresolved" },
      rarity: { state: "unknown", reason: "unresolved" },
      set: { state: "unknown", reason: "unresolved" },
      manaCost: { state: "unknown", reason: "unresolved" },
      art: {
        state: "known",
        printingId,
        faceIndex: 0,
        setCode: "tst",
        collectorNumber: "043",
        rarity: { state: "unknown", reason: "unresolved" },
        previewKind: "assigned",
        smallImage: true,
      },
    },
  ],
  tokens: [],
};

async function renderPrecon(fetch: (input: RequestInfo | URL) => Promise<Response>, facts: PreconFactsResponse) {
  vi.stubGlobal("fetch", vi.fn(fetch));
  // Leave the idle warm-up queued so the hover path is what this spec exercises.
  vi.stubGlobal("requestIdleCallback", () => 1);
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <PreconReadOnlyView
        precon={detail}
        facts={{ state: "ready", data: facts }}
        onBack={() => {}}
        writeToken="fixture-token"
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { container, root };
}

function hoverKnownCard(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>(
    '.deck-entry-thumbnail-button[aria-label="View Known Card card details"]',
  );
  expect(button).not.toBeNull();
  button?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
}

describe("Explore precon hover preview", () => {
  it("loads a hovered card once and reuses the cached preview", async () => {
    const requests: string[] = [];
    const { container, root } = await renderPrecon(async (input) => {
      if (new URL(String(input), "http://x").pathname === "/api/cards/printings") requests.push(String(input));
      return Response.json(printingBody(printingId));
    }, hoverFacts);
    try {
      await act(async () => {
        hoverKnownCard(container);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain(`printingId=${printingId}`);
      expect(container.querySelector(".deck-list-preview-title")?.textContent).toContain("Known Card");

      await act(async () => {
        hoverKnownCard(container);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(requests).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the generic unavailable message when the printing payload fails", async () => {
    const { container, root } = await renderPrecon(
      async () => Response.json({ error: "Fixture preview failure" }, { status: 500 }),
      hoverFacts,
    );
    try {
      await act(async () => {
        hoverKnownCard(container);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const unavailable = container.querySelector(".deck-list-preview-unavailable");
      expect(unavailable?.textContent).toContain("The card preview will appear here.");
      expect(container.textContent).not.toContain("Fixture preview failure");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("Explore precon open", () => {
  it("starts the detail and facts reads together instead of serializing them", async () => {
    const pending: Array<{ url: string; resolve: (response: Response) => void }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) =>
        String(input) === "/api/catalog/status"
          ? Promise.resolve(Response.json({ active: null }))
          : new Promise<Response>((resolve) => {
              pending.push({ url: String(input), resolve });
            }),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<PreconExplore preconId={summary.id} writeToken="fixture-token" />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(pending.map((call) => call.url)).toEqual(
        expect.arrayContaining([`/api/precons/${summary.id}`, `/api/precons/${summary.id}/facts`]),
      );
      // Both reads were issued before either response settled.
      expect(pending.filter((call) => call.url !== "/api/precons")).toHaveLength(2);

      for (const call of pending) {
        call.resolve(
          call.url === "/api/precons"
            ? Response.json({ precons: [summary] })
            : call.url.endsWith("/facts")
              ? Response.json({ entries: [], facts: [], tokens: [] })
              : Response.json(detail),
        );
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container.querySelector(".precon-detail-header h2")?.textContent).toBe("Sample Precon");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the existing card-facts message when facts is refused with 422", async () => {
    preconCache.setIdentity("fresh-test-catalog");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/precons") return Response.json({ precons: [summary] });
        if (url.endsWith("/facts"))
          return Response.json({ error: "This precon's commander is not in the catalog." }, { status: 422 });
        return Response.json(detail);
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<PreconExplore preconId={summary.id} writeToken="fixture-token" />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container.textContent).toContain("Card facts could not be loaded.");
      expect(container.textContent).toContain("This precon's commander is not in the catalog.");
      expect(container.textContent).toContain("Sample Precon");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps Add to my decks disabled after a definitive commander refusal", async () => {
    const copy = vi.fn(async () =>
      Response.json(
        { error: "This precon's commander is not in the catalog.", code: "precon-commander-unresolved" },
        { status: 422 },
      ),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "POST" ? copy() : Response.json({ tokens: [] }),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <PreconReadOnlyView
            precon={detail}
            facts={{ state: "ready", data: { entries: [], facts: [], tokens: [] } }}
            onBack={() => {}}
            writeToken="fixture-token"
          />,
        );
      });
      const button = container.querySelector<HTMLButtonElement>(".precon-copy .primary-button")!;
      await act(async () => {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        [...container.querySelectorAll(".precon-info-full .precon-copy-error")].map((node) => node.textContent),
      ).toEqual(["This precon's commander is not in the catalog."]);
      expect(container.querySelectorAll('.precon-info-full [role="alert"]')).toHaveLength(1);
      expect(button.disabled).toBe(true);
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(copy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps Add to my decks retryable after a transient copy failure", async () => {
    const copy = vi.fn(async () => Response.json({ error: "Another copy is already running." }, { status: 409 }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "POST" ? copy() : Response.json({ tokens: [] }),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <PreconReadOnlyView
            precon={detail}
            facts={{ state: "ready", data: { entries: [], facts: [], tokens: [] } }}
            onBack={() => {}}
            writeToken="fixture-token"
          />,
        );
      });
      const button = container.querySelector<HTMLButtonElement>(".precon-copy .primary-button")!;
      await act(async () => {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container.querySelector(".precon-copy-error")?.textContent).toBe("Another copy is already running.");
      expect(button.disabled).toBe(false);
      await act(async () => {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(copy).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});

it("prefetches a tile only after the pointer rests for 150ms", async () => {
  vi.useFakeTimers();
  // Its own id: the shared cache keeps what earlier tests opened.
  const precon = { ...summary, id: "prefetch_TST" };
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/catalog/status") return Response.json({ active: null });
      requests.push(url);
      return url.endsWith("/facts") ? Response.json({ entries: [], facts: [], tokens: [] }) : Response.json(detail);
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PreconTile precon={precon} onOpen={() => {}} />));
    const tile = container.querySelector<HTMLButtonElement>(".precon-tile")!;
    await act(async () => {
      tile.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      await vi.advanceTimersByTimeAsync(100);
      tile.dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body }),
      );
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(requests).toEqual([]);

    await act(async () => {
      tile.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      await vi.advanceTimersByTimeAsync(149);
    });
    expect(requests).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(requests.sort()).toEqual([`/api/precons/${precon.id}`, `/api/precons/${precon.id}/facts`].sort());

    requests.length = 0;
    await act(async () => {
      tile.dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body }),
      );
      tile.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(requests).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("opens the tile menu with keyboard and restores focus on Escape", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PreconTile precon={summary} onOpen={() => {}} />));
    const tile = container.querySelector<HTMLButtonElement>(".precon-tile")!;
    tile.focus();
    await act(async () =>
      tile.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })),
    );
    const items = container.querySelectorAll('[role="menuitem"]');
    expect([...items].map((item) => item.textContent)).toEqual([
      "Add to My Decks",
      "Export",
      "Add commander to wishlist",
    ]);
    expect(document.activeElement).toBe(items[0]);
    await act(async () => items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement).toBe(items[1]);
    await act(async () => items[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.activeElement).toBe(tile);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("opens the wishlist step from the tile's right-click menu", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const fetched: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      if (url === "/api/wishlists") return Response.json({ wishlists: [] });
      throw new Error(`unexpected request ${url}`);
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<PreconTile precon={summary} onOpen={() => {}} writeToken="fixture-token" />);
    });
    const tile = container.querySelector<HTMLButtonElement>(".precon-tile")!;
    await act(async () => {
      tile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }));
    });
    const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Add commander to wishlist",
    );
    expect(choice).toBeDefined();
    await act(async () => choice!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const panel = document.querySelector<HTMLElement>(".add-to-deck-panel");
    expect(panel?.querySelector(".add-to-deck-panel-heading strong")?.textContent).toBe("Add to wishlist");
    expect(panel?.querySelector('input[maxlength="100"]')).not.toBeNull();
    expect(fetched).toContain("/api/wishlists");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
