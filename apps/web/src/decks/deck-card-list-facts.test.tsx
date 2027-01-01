// @vitest-environment happy-dom
import {
  type DeckDocument,
  type DeckEntry,
  deckEntryIdSchema,
  oracleIdSchema,
  printingIdSchema,
} from "@mtg-tool/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { DeckCardList } from "./deck-card-list.js";
import type { DeckEntryFacts } from "./deck-facts.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const printingId = printingIdSchema.parse("30000000-0000-4000-8000-000000000001");
const entry: DeckEntry = {
  entryId: deckEntryIdSchema.parse("10000000-0000-4000-8000-000000000001"),
  board: "mainboard",
  quantity: 2,
  name: "Fixture Card",
  identity: {
    state: "known",
    oracleId: oracleIdSchema.parse("20000000-0000-4000-8000-000000000001"),
  },
  printing: { state: "unlocked" },
};

const deckDocument = {
  deckId: "fixture-deck",
  version: {
    versionId: "fixture-version",
    revision: 1,
    title: "Fixture Deck",
    entries: [entry],
    tokens: [],
  },
} as unknown as DeckDocument;

const unknown = { state: "unknown", reason: "not-in-source" } as const;
const fact: DeckEntryFacts = {
  entryId: entry.entryId,
  manaValue: unknown,
  type: unknown,
  colors: unknown,
  rarity: unknown,
  set: unknown,
  manaCost: unknown,
  art: {
    state: "known",
    printingId,
    faceIndex: 0,
    setCode: "tst",
    collectorNumber: "001",
    rarity: unknown,
    previewKind: "assigned",
    smallImage: true,
  },
};

function workspace(deckCardView: "list" | "columns" | "stacks" = "list", deckFilterValue = ""): DeckWorkspace {
  return {
    displayedDocument: deckDocument,
    buildMode: false,
    buildView: "list",
    deckCardView,
    deckSort: "name",
    deckDirection: "asc",
    deckFilterField: "name",
    deckFilterValue,
    deckGroup: "none",
    organizationOpen: false,
    unavailableEntryArt: {},
    setUnavailableEntryArt: () => {},
    deckHoverPreview: null,
    deckPreviewVariants: new Map(),
    showDeckHoverPreview: () => {},
    onOpenCard: () => {},
    setDeckCardView: () => {},
    setDeckSort: () => {},
    setDeckDirection: () => {},
    setDeckFilterField: () => {},
    setDeckFilterValue: () => {},
    setDeckGroup: () => {},
    setOrganizationOpen: () => {},
    editsAllowed: false,
    catalogFacts: null,
    catalogFactsFailed: false,
  } as unknown as DeckWorkspace;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

async function render(
  factsByEntry: Map<string, DeckEntryFacts>,
  deckCardView: "list" | "columns" | "stacks" = "list",
  deckFilterValue = "",
) {
  if (!container) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => {
    root?.render(
      <DeckCardList
        workspace={workspace(deckCardView, deckFilterValue)}
        entries={deckDocument.version.entries}
        factsByEntry={factsByEntry}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

test("renders the document's rows before facts arrive and invents no art", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  const view = await render(new Map());

  expect(view.querySelectorAll(".deck-entry-row")).toHaveLength(1);
  expect(view.querySelector(".deck-entry-name")?.textContent).toBe("Fixture Card");
  expect(view.textContent).not.toContain("Loading card details");
  expect(view.querySelector(".deck-entry-thumbnail img")).toBeNull();
});

test("Organize offers Role directly after Type and groups the list by the supplied role", async () => {
  const view = await render(new Map());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  function OrganizedDeck() {
    const [deckGroup, setDeckGroup] = useState<DeckWorkspace["deckGroup"]>("none");
    const roles = new Map([
      [entry.entryId, { ...fact, role: "ramp", type: { state: "known", value: "Artifact" } } as const],
    ]);
    return (
      <DeckCardList
        workspace={{ ...workspace(), deckGroup, setDeckGroup, organizationOpen: true }}
        entries={[entry]}
        factsByEntry={roles}
      />
    );
  }
  await act(async () => root?.render(<OrganizedDeck />));
  const select = [...view.querySelectorAll("label")]
    .find((label) => label.textContent?.startsWith("Group by"))
    ?.querySelector("select")!;
  const options = [...select.options].map((option) => option.text);
  expect(options.slice(options.indexOf("Type"), options.indexOf("Type") + 2)).toEqual(["Type", "Role"]);
  await act(async () => {
    select.value = "role";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(view.textContent).toContain("Ramp");
  expect(view.querySelectorAll(".deck-entry-row")).toHaveLength(1);
});

test("fills the row's art when its facts arrive without another row render", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  const view = await render(new Map());

  await act(async () => {
    root?.render(
      <DeckCardList
        workspace={workspace()}
        entries={deckDocument.version.entries}
        factsByEntry={new Map([[entry.entryId, fact]])}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(view.querySelectorAll(".deck-entry-row")).toHaveLength(1);
  expect(view.querySelector(".deck-entry-thumbnail img")?.getAttribute("src")).toBe(
    `/api/images/${printingId}/0/small`,
  );
});

test("crops a Saga row's shown face in list view with the normal image", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  const saga: DeckEntryFacts = { ...fact, type: { state: "known", value: "Enchantment — Saga" } };
  const view = await render(new Map([[entry.entryId, saga]]));
  const image = view.querySelector(".deck-entry-thumbnail img");

  expect(image?.classList.contains("card-crop--saga")).toBe(true);
  expect(image?.getAttribute("src")).toBe(`/api/images/${printingId}/0/normal`);
});

test.each(["list", "columns", "stacks"] as const)(
  "shows the deck search no-match message in %s view while a match still shows the card",
  async (view) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ tokens: [] })),
    );
    const matched = await render(new Map(), view, "Fixture");
    expect(matched.querySelectorAll(".deck-entry-row")).toHaveLength(1);
    expect(matched.textContent).not.toContain("No cards match your search.");

    const empty = await render(new Map(), view, "Missing card");
    expect(empty.querySelectorAll(".deck-entry-row")).toHaveLength(0);
    expect(empty.textContent).toContain("No cards match your search.");
  },
);

test("Clear search empties the deck search, restores the list and returns focus to the search box", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  function Harness() {
    const [filter, setFilter] = useState("Missing card");
    return (
      <DeckCardList
        workspace={{ ...workspace("list", filter), setDeckFilterValue: setFilter }}
        entries={deckDocument.version.entries}
        factsByEntry={new Map()}
      />
    );
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Harness />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const view = container;
  expect(view.textContent).toContain("No cards match your search.");
  expect(view.querySelectorAll(".deck-entry-row")).toHaveLength(0);
  const input = view.querySelector<HTMLInputElement>(".deck-browse-search input")!;
  expect(input.value).toBe("Missing card");
  const clear = [...view.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === "Clear search",
  )!;
  expect(clear.classList.contains("secondary-button")).toBe(true);
  await act(async () => clear.click());
  expect(input.value).toBe("");
  expect(view.querySelectorAll(".deck-entry-row")).toHaveLength(1);
  expect(document.activeElement).toBe(input);
});

test("keeps the default crop in columns view", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tokens: [] })),
  );
  const saga: DeckEntryFacts = { ...fact, type: { state: "known", value: "Enchantment — Saga" } };
  const view = await render(new Map([[entry.entryId, saga]]), "columns");
  const image = view.querySelector(".deck-entry-thumbnail img");

  expect(image?.classList.contains("card-crop--saga")).toBe(false);
});

test("marks a list row that has no picture, and leaves the name alone in Columns", async () => {
  const list = await render(new Map());
  expect(list.querySelector(".card-directory-image-unavailable")?.getAttribute("title")).toBe(
    "No picture for this printing",
  );
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  const columns = await render(new Map(), "columns");
  expect(columns.querySelector(".card-directory-image-unavailable")).toBeNull();
});
