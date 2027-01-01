// @vitest-environment happy-dom
import { type DeckEntry, type DeckTokensResponse, deckEntryIdSchema, oracleIdSchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BuildTokensSection,
  mergeDeckTokens,
  TokenCardOpenContext,
  type TokenCardOpen,
  TokenGrid,
} from "./build-tokens-section.js";

const oracleId = (n: number) => oracleIdSchema.parse(`10000000-0000-4000-8000-00000000000${n}`);
const entry = (n: number, name: string, board: DeckEntry["board"] = "mainboard", known = true): DeckEntry => ({
  entryId: deckEntryIdSchema.parse(`20000000-0000-4000-8000-00000000000${n}`),
  name,
  board,
  quantity: 1,
  identity: known
    ? { state: "known", oracleId: oracleId(n) }
    : { state: "unknown", unresolvedId: name as never, reason: "not-provided" },
  printing: { state: "unlocked" },
});

const response: DeckTokensResponse = {
  tokens: [
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000001",
      name: "Treasure",
      typeLine: "Token Artifact — Treasure",
      image: { printingId: "30000000-0000-4000-8000-000000000001", faceIndex: -1 },
      creators: [
        { oracleId: oracleId(1), name: "Smuggler" },
        { oracleId: oracleId(2), name: "Pirate" },
      ],
    },
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000002",
      name: "Goblin",
      typeLine: "Token Creature — Goblin",
      creators: [{ oracleId: oracleId(1), name: "Smuggler" }],
    },
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000003",
      name: "Elspeth Emblem",
      typeLine: "Emblem — Elspeth",
      image: { printingId: "30000000-0000-4000-8000-000000000003", faceIndex: 0 },
      creators: [{ oracleId: oracleId(2), name: "Pirate" }],
    },
  ],
};

let container: HTMLElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let onOpenCard: ReturnType<typeof vi.fn<TokenCardOpen>>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fetchMock = vi.fn(async () => Response.json(response));
  onOpenCard = vi.fn<TokenCardOpen>();
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(entries: DeckEntry[]) {
  await act(async () => {
    root.render(
      <TokenCardOpenContext.Provider value={onOpenCard}>
        <BuildTokensSection entries={entries} />
      </TokenCardOpenContext.Provider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("lists tokens and extras with their creators, and never draws an image the data lacks", async () => {
  await render([entry(1, "Smuggler"), entry(2, "Pirate", "commander")]);
  expect(fetchMock.mock.calls[0]?.[0]).toContain(`oracleIds=${oracleId(1)}%2C${oracleId(2)}`);
  expect([...container.querySelectorAll("h2, h3")].map((heading) => heading.textContent)).toEqual([
    "Tokens and extras",
    "Tokens",
    "Extras",
  ]);
  expect([...container.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual([
    "/api/images/30000000-0000-4000-8000-000000000001/-1/normal",
    "/api/images/30000000-0000-4000-8000-000000000003/0/normal",
  ]);
  expect([...container.querySelectorAll(".build-tokens-grid")].map((grid) => grid.children.length)).toEqual([2, 1]);
  // The unresolved Goblin has a name and type line but a placeholder, not an image.
  expect(container.querySelector(".build-token-placeholder")?.textContent).toBe("Goblin");
  expect(container.textContent).toContain("Made by 2 cards");
  expect(container.textContent).toContain("Made by 1 card");
  expect(container.textContent).toContain("Pirate");
});

it("opens each image-bearing token on its own printing and walks the image-bearing tokens", async () => {
  await render([entry(1, "Smuggler"), entry(2, "Pirate", "commander")]);
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("button[aria-label^='View ']")];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "View Treasure card details",
    "View Elspeth Emblem card details",
  ]);
  expect(buttons.every((button) => button.type === "button")).toBe(true);
  await act(async () => buttons[1]!.click());
  expect(onOpenCard).toHaveBeenCalledWith(
    { oracleId: "30000000-0000-4000-8000-000000000003", printingId: "30000000-0000-4000-8000-000000000003" },
    [
      expect.objectContaining({
        entryId: "30000000-0000-4000-8000-000000000001",
        name: "Treasure",
        printingId: "30000000-0000-4000-8000-000000000001",
        editable: false,
      }),
      expect.objectContaining({
        entryId: "30000000-0000-4000-8000-000000000003",
        name: "Elspeth Emblem",
        printingId: "30000000-0000-4000-8000-000000000003",
        editable: false,
      }),
    ],
    1,
  );
  const goblin = [...container.querySelectorAll(".build-token")].find((item) => item.textContent?.includes("Goblin"))!;
  expect(goblin.querySelector("button")).toBeNull();
});

it("replaces a failed token picture when the printing behind the same token row changes", async () => {
  const token = {
    relatedScryfallId: "30000000-0000-4000-8000-000000000020",
    name: "Fixture Token",
    typeLine: "Token Artifact — Fixture",
    image: { printingId: "30000000-0000-4000-8000-000000000020", faceIndex: -1 },
  };
  await act(async () => {
    root.render(<TokenGrid title="Tokens" tokens={[token]} />);
  });
  const image = container.querySelector("img")!;
  await act(async () => void image.dispatchEvent(new Event("error")));
  expect(container.querySelector(".build-token-placeholder")).not.toBeNull();
  const replacement = {
    ...token,
    image: { printingId: "30000000-0000-4000-8000-000000000021", faceIndex: -1 },
  };
  await act(async () => {
    root.render(<TokenGrid title="Tokens" tokens={[replacement]} />);
  });
  expect(container.querySelector(".build-token-placeholder")).toBeNull();
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "/api/images/30000000-0000-4000-8000-000000000021/-1/normal",
  );
});

it("asks only for mainboard and commander cards with a known identity", async () => {
  await render([
    entry(1, "Smuggler"),
    entry(2, "Maybe Card", "maybeboard"),
    entry(3, "Side Card", "sideboard"),
    entry(4, "Mystery", "mainboard", false),
  ]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`oracleIds=${oracleId(1)}`);
  expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain(oracleId(2));
});

it("opens the shared printing menu from a token tile's context menu", async () => {
  const onSaveToken = vi.fn(async () => "");
  await act(async () => {
    root.render(
      <TokenCardOpenContext.Provider value={onOpenCard}>
        <BuildTokensSection entries={[entry(1, "Smuggler")]} onSaveToken={onSaveToken} />
      </TokenCardOpenContext.Provider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const tile = container.querySelector<HTMLElement>('[data-token-id="30000000-0000-4000-8000-000000000001"]')!;
  await act(async () => {
    tile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
  });
  const item = container.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  expect(item.textContent).toBe("Change printing…");
  await act(async () => item.click());
  expect(container.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe("Choose a printing for Treasure");
});

it("shows an empty state for an empty deck without reading the catalog", async () => {
  await render([]);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(container.textContent).toMatch(/No cards yet/);
});

it("says none were found when the deck's cards make nothing", async () => {
  fetchMock.mockResolvedValue(Response.json({ tokens: [] }));
  await render([entry(1, "Smuggler")]);
  expect(container.textContent).toContain("No tokens or extras for these cards.");
});

it("says it could not load, keeping the heading, when the read fails", async () => {
  fetchMock.mockResolvedValue(Response.json({ error: "Catalog unavailable" }, { status: 503 }));
  await render([entry(1, "Smuggler")]);
  expect(container.textContent).toContain("Could not load tokens and extras");
  expect(container.querySelector("h2")?.textContent).toBe("Tokens and extras");
});

it("reloads when the draft changes", async () => {
  await render([entry(1, "Smuggler")]);
  await render([entry(1, "Smuggler"), entry(2, "Pirate")]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("keeps precon printings and creators while adding only unmatched derived identities", () => {
  const card = (id: string, name: string, typeLine: string) => ({ relatedScryfallId: id, name, typeLine });
  const stored = [
    card("s1", "Gnome", "Token Creature — Gnome"),
    card("s2", "Golem", "Token Artifact Creature — Golem"),
    card("s3", "Golem", "Token Creature — Golem"),
    card("s4", "Incubator // Phyrexian", "Token Artifact — Incubator // Token Artifact Creature — Phyrexian"),
    card("s5", "Punchcard // Punchcard", "Card // Card"),
  ];
  const creators = [{ oracleId: oracleId(1), name: "Maker" }];
  const derived = [
    card("d1", "gnome", "Token Creature — Gnome"),
    card("d2", "Golem", "Token Artifact Creature — Golem"),
    card("d3", "Incubator", "Token Artifact — Incubator"),
    card("d4", "Bird", "Token Creature — Bird"),
    card("d5", "Thopter", "Token Artifact Creature — Thopter"),
  ].map((token) => ({ ...token, creators }));
  const result = mergeDeckTokens(stored, derived);
  expect(result.map((token) => token.relatedScryfallId)).toEqual(["s1", "s2", "s3", "s4", "s5", "d4", "d5"]);
  expect(result[0]).toMatchObject({ creators });
  expect(result[1]).toMatchObject({ creators });
  expect(result[3]).toMatchObject({ creators });
  expect(mergeDeckTokens([], derived)).toEqual(derived);
  expect(mergeDeckTokens(stored, [])).toEqual(stored);
  expect(mergeDeckTokens([], [derived[0]!, { ...derived[0]!, relatedScryfallId: "d6" }])).toHaveLength(2);
});

it("hides the newly derived token behind a deck choice saved against the old Japanese id", () => {
  const creators = [{ oracleId: oracleId(1), name: "Maker" }];
  const saved = {
    relatedScryfallId: "chosen",
    replaces: "japanese",
    name: "Fixture Mite",
    image: { printingId: "chosen", faceIndex: -1 },
  };
  const derived = [
    {
      relatedScryfallId: "english",
      name: "Fixture Mite",
      typeLine: "Token Artifact Creature — Fixture Mite",
      image: { printingId: "english", faceIndex: -1 },
      creators,
    },
  ];
  // The saved choice has no type line, so its single derived token of that name still matches.
  expect(mergeDeckTokens([saved], derived)).toEqual([{ ...saved, creators }]);
  const twoTypes = [
    ...derived,
    {
      ...derived[0]!,
      relatedScryfallId: "other",
      typeLine: "Token Artifact — Other",
    },
  ];
  expect(mergeDeckTokens([saved], twoTypes).map((token) => token.relatedScryfallId)).toEqual([
    "chosen",
    "english",
    "other",
  ]);
});
