// @vitest-environment happy-dom
import {
  type DeckEntry,
  type DeckTokenCard,
  type DeckTokensResponse,
  deckEntryIdSchema,
  oracleIdSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TokenCardOpenContext, type TokenCardOpen } from "./build/build-tokens-section.js";
import { DeckTokensBlock } from "./deck-tokens-block.js";

const oracleId = oracleIdSchema.parse("10000000-0000-4000-8000-000000000001");
const entries: DeckEntry[] = [
  {
    entryId: deckEntryIdSchema.parse("20000000-0000-4000-8000-000000000001"),
    name: "Smuggler",
    board: "mainboard",
    quantity: 1,
    identity: { state: "known", oracleId },
    printing: { state: "unlocked" },
  },
];
const response: DeckTokensResponse = {
  tokens: [
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000001",
      name: "Treasure",
      typeLine: "Token Artifact — Treasure",
      image: { printingId: "30000000-0000-4000-8000-000000000001", faceIndex: -1 },
      creators: [
        { oracleId, name: "Smuggler" },
        { oracleId: oracleIdSchema.parse("10000000-0000-4000-8000-000000000002"), name: "Pirate" },
      ],
    },
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000002",
      name: "Test Emblem",
      typeLine: "Emblem — Test",
      creators: [{ oracleId, name: "Smuggler" }],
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

async function render(tokens?: DeckTokenCard[]) {
  await act(async () => {
    root.render(
      <TokenCardOpenContext.Provider value={onOpenCard}>
        <DeckTokensBlock entries={entries} tokens={tokens} />
      </TokenCardOpenContext.Provider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
const toggle = () => container.querySelector("button") as HTMLButtonElement;

it("is collapsed by default, names the count and toggles", async () => {
  await render();
  expect(toggle().textContent).toBe("Tokens and extras (2)");
  expect(toggle().className).toContain("secondary-button");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector("li")).toBeNull();
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector("#deck-tokens-block-body")).not.toBeNull();
  await act(async () => toggle().click());
});

it("starts collapsed again after unmounting and mounting", async () => {
  await render();
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
});

it("opens Build's token grid, split into tokens and extras", async () => {
  await render();
  await act(async () => toggle().click());
  expect([...container.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual(["Tokens", "Extras"]);
  expect(container.querySelectorAll(".build-tokens-grid")).toHaveLength(2);
  expect(container.querySelector(".build-token img")?.getAttribute("src")).toBe(
    "/api/images/30000000-0000-4000-8000-000000000001/-1/normal",
  );
  // The emblem has no image, so it keeps a named placeholder rather than a broken face.
  expect(container.querySelector(".build-token-placeholder")?.textContent).toBe("Test Emblem");
  expect(container.textContent).toContain("Token Artifact — Treasure");
  expect(container.textContent).toContain("Made by 2 cards");
  await act(async () => toggle().click());
});

it("opens an image-bearing token with its own printing and leaves a no-image token inert", async () => {
  await render();
  await act(async () => toggle().click());
  const treasure = container.querySelector<HTMLButtonElement>('button[aria-label="View Treasure card details"]')!;
  expect(treasure.tagName).toBe("BUTTON");
  expect(treasure.type).toBe("button");
  treasure.focus();
  await act(async () => treasure.click());
  expect(onOpenCard).toHaveBeenCalledWith(
    { oracleId: "30000000-0000-4000-8000-000000000001", printingId: "30000000-0000-4000-8000-000000000001" },
    [
      {
        entryId: "30000000-0000-4000-8000-000000000001",
        name: "Treasure",
        oracleId: "30000000-0000-4000-8000-000000000001",
        quantity: 1,
        printingLocked: true,
        editable: false,
        board: "mainboard",
        printingId: "30000000-0000-4000-8000-000000000001",
        token: true,
        tokenEditable: false,
        typeLine: "Token Artifact — Treasure",
      },
    ],
    0,
  );
  const emblem = [...container.querySelectorAll(".build-token")].find((item) =>
    item.textContent?.includes("Test Emblem"),
  )!;
  expect(emblem.querySelector("button")).toBeNull();
  expect(emblem.querySelector(".build-token-placeholder")?.textContent).toBe("Test Emblem");
});

it("shows stored tokens first and only adds derived tokens with a different printing", async () => {
  const stored = [
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000001",
      name: "Stored Treasure",
      typeLine: "Token Artifact — Treasure",
    },
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000003",
      name: "Stored Clue",
      typeLine: "Token Artifact — Clue",
      image: { printingId: "30000000-0000-4000-8000-000000000003", faceIndex: -1 },
    },
  ];
  await render(stored);
  expect(toggle().textContent).toBe("Tokens and extras (3)");
  if (toggle().getAttribute("aria-expanded") === "false") await act(async () => toggle().click());
  expect(
    [...container.querySelectorAll(".build-token")].map((item) => item.querySelector("small")?.textContent),
  ).toEqual(["Token Artifact — Treasure", "Token Artifact — Clue", "Emblem — Test"]);
});

it("hides the derived token a stored replacement replaced and keeps its creators", async () => {
  const stored = [
    {
      relatedScryfallId: "30000000-0000-4000-8000-000000000003",
      replaces: "30000000-0000-4000-8000-000000000001",
      name: "Stored Treasure",
      typeLine: "Token Artifact — Treasure",
      image: { printingId: "30000000-0000-4000-8000-000000000003", faceIndex: -1 },
    },
  ];
  await render(stored);
  expect(toggle().textContent).toBe("Tokens and extras (2)");
  if (toggle().getAttribute("aria-expanded") === "false") await act(async () => toggle().click());
  expect(container.querySelector('[data-token-id="30000000-0000-4000-8000-000000000001"]')).toBeNull();
  const replacement = container.querySelector('[data-token-id="30000000-0000-4000-8000-000000000003"]')!;
  expect(replacement.textContent).toContain("Made by 2 cards");
});

it("renders nothing for an empty list", async () => {
  fetchMock.mockResolvedValue(Response.json({ tokens: [] }));
  await render();
  expect(container.innerHTML).toBe("");
});

it("shows only a status line when the read fails", async () => {
  fetchMock.mockResolvedValue(Response.json({ error: "down" }, { status: 503 }));
  await render();
  expect(container.querySelector("[role=status]")?.textContent).toBe("Could not load tokens and extras");
  expect(container.querySelector("button")).toBeNull();
});

it("keeps stored tokens visible when deriving relations fails", async () => {
  fetchMock.mockResolvedValue(Response.json({ error: "down" }, { status: 503 }));
  await render([{ relatedScryfallId: "stored", name: "Gnome", typeLine: "Token Creature — Gnome" }]);
  expect(toggle().textContent).toBe("Tokens and extras (1)");
  await act(async () => toggle().click());
  expect(container.textContent).toContain("Gnome");
});
