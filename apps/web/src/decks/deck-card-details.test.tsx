// @vitest-environment happy-dom
import { deckEntryIdSchema, deckEntrySchema, type DeckDocument, type DeckEntry } from "@mtg-tool/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckCardDetails } from "./deck-card-details.js";
import { type DeckCardNavigation, deckCardNavigationEntries } from "./deck-navigation.js";
import type { DeckEditorActions } from "./deck-screen-types.js";
import type { DeckSaveState } from "./edit-buffer.js";
import { moveOnePrintingCopy } from "./printing-quantity.js";

const oracleId = "10000000-0000-4000-8000-000000000001";
const id = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const entryId = (number: number) => `30000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const entry = (number: number, printing: number, quantity: number, board = "mainboard") =>
  deckEntrySchema.parse({
    entryId: entryId(number),
    board,
    name: "Fixture",
    quantity,
    identity: { state: "known", oracleId },
    printing: { state: "printing", printingId: id(printing), finish: { state: "exact", value: "nonfoil" } },
  });
const option = (number: number, extra: Record<string, unknown> = {}) => ({
  printingId: id(number),
  canonicalName: "Fixture",
  setCode: "tst",
  setName: "Test set",
  collectorNumber: String(number),
  language: "en",
  finish: "nonfoil",
  eligible: true,
  images: [],
  ...extra,
});
const picker = (variants: unknown[]) => ({
  state: "resolved",
  faces: [{ faceIndex: 0, name: "Fixture", manaCost: null, typeLine: "Artifact", oracleText: "Words." }].map(
    (face) => ({ ...face, power: null, toughness: null, loyalty: null, defense: null }),
  ),
  variants,
});
const tokenPrinting = (number: number, lang = "en") => ({
  printingId: id(number),
  name: "Treasure",
  typeLine: "Token Artifact — Treasure",
  setCode: "ttk",
  setName: "Token set",
  collectorNumber: `T${number}`,
  lang,
  faceIndex: -1,
  imageUrl: `/api/images/${id(number)}/-1/small`,
});
/** The one-printing read of a token: no card, only the printing. */
const exactToken = (number = 1) => ({
  state: "resolved",
  card: { canonicalName: "Treasure" },
  filters: { comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null }, asOf: "" },
  variants: [
    {
      ...option(number, {
        canonicalName: "Treasure",
        comparisonPrice: { state: "missing" },
        images: [
          {
            faceIndex: -1,
            status: "highres_scan",
            smallUri: { state: "known", value: `/api/images/${id(number)}/-1/small` },
            normalUri: { state: "unknown", reason: "not-provided" },
          },
        ],
      }),
      printedName: "Treasure",
      games: ["paper"],
      exclusionReasons: [],
      observations: [],
      textFaces: [
        {
          faceIndex: 0,
          oracleText: { state: "known", value: "Words." },
          printedText: { state: "unknown", reason: "not-in-source" },
          flavorText: { state: "unknown", reason: "not-in-source" },
          oracleSource: { state: "known", value: id(number) },
          printingSource: { state: "known", value: id(number) },
        },
      ],
      isResolvedPrinting: true,
    },
  ],
});
const token: DeckCardNavigation = {
  entryId: id(1),
  name: "Treasure",
  oracleId: id(1),
  quantity: 1,
  printingLocked: true,
  editable: false,
  board: "mainboard",
  printingId: id(1),
  token: true,
  tokenEditable: true,
  typeLine: "Token Artifact — Treasure",
};

let container: HTMLDivElement;
let root: Root;
let printings: unknown[];
let owned: unknown[];
let tokenListing: () => Response;
let exactRead: () => Response;
let writes: string[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  printings = [option(1), option(2), option(3)];
  owned = [];
  writes = [];
  exactRead = () => Response.json({ error: "Not in this test" }, { status: 503 });
  tokenListing = () => Response.json({ options: [tokenPrinting(1), tokenPrinting(2), tokenPrinting(3, "ja")] });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") writes.push(path);
      if (path.includes("printing-picker")) return Response.json(picker(printings));
      if (path.includes("printing-counts")) return Response.json({ counts: owned });
      if (path.includes("token-printings")) return tokenListing();
      return exactRead();
    }),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const useIt = "Use this printing";
const useOne = "Use this printing for 1 copy";
const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 10)));
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  )!;
const click = async (name: string) => {
  const target = button(name);
  if (!target) throw new Error(`no button ${name}: ${tiles().join(" | ")}`);
  await act(async () => target.click());
  await flush();
};
const tiles = () =>
  [...container.querySelectorAll(".card-view-tile > button")].map((item) => item.getAttribute("aria-label"));
const pressedTile = () =>
  container.querySelector('.card-view-tile > [aria-pressed="true"]')?.getAttribute("aria-label");
const status = () => container.querySelector('.card-view-status[role="status"]')?.textContent;

/** The open deck around the view: edits run on real rows and the address follows the row shown, as in `main.tsx`. */
async function open({
  entries = [entry(1, 1, 4)],
  items,
  owner = "deck" as "deck" | "precon" | "wishlist",
  start = 0,
  saveState,
}: {
  entries?: DeckEntry[];
  items?: DeckCardNavigation[];
  owner?: "deck" | "precon" | "wishlist";
  start?: number;
  saveState?: DeckSaveState;
} = {}) {
  const deck = { entries };
  const calls = { close: vi.fn(), step: vi.fn(), show: vi.fn(), tokenReplaced: vi.fn() };
  const editor = {
    editFrom: { deckId: "", buildMode: false, entries: () => deck.entries, apply: vi.fn() },
    changeQuantity: vi.fn<DeckEditorActions["changeQuantity"]>(async () => "Quantity changed."),
    remove: vi.fn<DeckEditorActions["remove"]>(async () => "Fixture removed from the deck."),
    moveCopy: vi.fn<DeckEditorActions["moveCopy"]>(),
    moveBoard: vi.fn<DeckEditorActions["moveBoard"]>(async () => "Moved."),
    saveTokenPrinting: vi.fn<DeckEditorActions["saveTokenPrinting"]>(async () => ""),
    retrySave: vi.fn<DeckEditorActions["retrySave"]>(async () => true),
  };
  function Deck() {
    const [rows, setRows] = useState(deck.entries);
    const [navItems, setNavItems] = useState<DeckCardNavigation[] | null>(items ?? null);
    const list = navItems ?? deckCardNavigationEntries({ version: { entries: rows } } as DeckDocument);
    const [shown, setShown] = useState({ entryId: list[start]!.entryId, printingId: list[start]!.printingId ?? id(1) });
    editor.moveCopy.mockImplementation(async (from, choice) => {
      const moved = moveOnePrintingCopy(deck.entries, from, choice, deckEntryIdSchema.parse(crypto.randomUUID()));
      deck.entries = moved.entries;
      setRows(moved.entries);
      return { message: "1 copy moved.", entryId: moved.entryId };
    });
    return (
      <DeckCardDetails
        owner={owner}
        items={list}
        item={list.find((item) => item.entryId === shown.entryId)}
        printingId={shown.printingId}
        editor={() => editor}
        saveState={saveState}
        writeToken="token"
        onShow={(printingId, next) => {
          calls.show(printingId, next);
          setShown((current) => ({ printingId, entryId: next ?? current.entryId }));
        }}
        onTokenReplaced={(entryId, printingId, tokenId) => {
          calls.tokenReplaced(entryId, printingId, tokenId);
          setNavItems(
            (current) =>
              current &&
              current.map((item) =>
                item.token && item.entryId === entryId
                  ? { ...item, entryId: tokenId, oracleId: tokenId, printingId }
                  : item,
              ),
          );
          setShown((current) => ({ ...current, entryId: tokenId, printingId }));
        }}
        onStep={calls.step}
        onClose={calls.close}
      />
    );
  }
  await act(async () => root.render(<Deck />));
  await flush();
  return { deck, editor, calls };
}
const quantities = (entries: readonly DeckEntry[]) =>
  entries.map((item) => [item.printing.state === "printing" && item.printing.printingId, item.quantity]);

describe("an editable deck row", () => {
  it("only shows a clicked printing or finish; the deck changes with its own button", async () => {
    printings = [option(1), option(2), option(2, { finish: "foil" })];
    const { deck, editor, calls } = await open();
    expect(button(useOne).getAttribute("aria-disabled")).toBe("true");
    await click(useOne);
    await click("Test set #2");
    await click("Foil");
    expect(pressedTile()).toBe("Test set #2");
    expect(button("Foil").getAttribute("aria-pressed")).toBe("true");
    expect(calls.show).toHaveBeenLastCalledWith(id(2), entryId(1));
    expect(editor.moveCopy).not.toHaveBeenCalled();
    expect(quantities(deck.entries)).toEqual([[id(1), 4]]);
    await click(useOne);
    expect(editor.moveCopy.mock.calls).toMatchObject([[entryId(1), { printingId: id(2), finish: "foil" }]]);
    await click("Test set #1, 3 in deck");
    expect(status()).toBe("");
    expect(button(useOne).getAttribute("aria-disabled")).toBe("true");
  });

  it("moves one copy per press, as one edit each, and no tile moves", async () => {
    // Printing 3 is owned, so it comes before 2: the order set at opening has to last.
    owned = [
      {
        printingId: id(3),
        finish: "nonfoil",
        quantity: 2,
        holders: [{ kind: "binder", collectionId: null, displayName: null, quantity: 2 }],
      },
    ];
    const { deck, editor } = await open();
    expect(tiles()).toEqual(["Test set #1, 4 in deck", "Test set #3, 2 owned", "Test set #2"]);
    await click("Test set #2");
    await click(useOne);
    expect(status()).toBe("1 copy moved.");
    await click(useOne);
    expect(editor.moveCopy).toHaveBeenCalledTimes(2);
    expect(quantities(deck.entries)).toEqual([
      [id(1), 2],
      [id(2), 2],
    ]);
    expect(tiles()).toEqual(["Test set #1, 2 in deck", "Test set #3, 2 owned", "Test set #2, 2 in deck"]);
    expect(pressedTile()).toBe("Test set #2, 2 in deck");
    expect(container.querySelector('[aria-label="Quantity 2"]')).not.toBeNull();
  });

  it("switches a single copy, finish included, and follows it", async () => {
    printings = [option(1), option(2), option(2, { finish: "foil" })];
    const { deck, calls } = await open({ entries: [entry(1, 1, 1)] });
    await click("Test set #2");
    await click(useIt);
    expect(pressedTile()).toBe("Test set #2, 1 in deck");
    expect(calls.show).toHaveBeenLastCalledWith(id(2), entryId(1));
    expect(button("Regular").getAttribute("aria-pressed")).toBe("true");
    expect(button(useIt).getAttribute("aria-disabled")).toBe("true");
    await click("Foil");
    await click(useIt);
    expect(button("Foil").getAttribute("aria-pressed")).toBe("true");
    expect(deck.entries).toMatchObject([
      { entryId: entryId(1), quantity: 1, printing: { finish: { state: "exact", value: "foil" } } },
    ]);
  });

  it("says why an edit failed and leaves the row as it was", async () => {
    const { deck, editor } = await open();
    await click("Test set #2");
    editor.moveCopy.mockImplementation(async () => ({ message: "Not saved: offline." }));
    await click(useOne);
    expect(status()).toBe("Not saved: offline.");
    editor.moveCopy.mockRejectedValue(new Error("Broken."));
    await click(useOne);
    expect(status()).toBe("Broken.");
    expect(quantities(deck.entries)).toEqual([[id(1), 4]]);
  });

  it("takes no second choice while one is running", async () => {
    const { editor } = await open();
    let finish = (_result: { message: string }) => {};
    await click("Test set #2");
    editor.moveCopy.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await click(useOne);
    expect(button(useOne).getAttribute("aria-disabled")).toBe("true");
    await click(useOne);
    await click("Sideboard");
    expect(editor.moveCopy).toHaveBeenCalledTimes(1);
    expect(editor.moveBoard).not.toHaveBeenCalled();
    await act(async () => finish({ message: "Done." }));
    expect(button(useOne).getAttribute("aria-disabled")).toBeNull();
  });

  it("shows a printing the deck can't hold, refuses to use it and gives the reason", async () => {
    printings = [option(1), option(2, { eligible: false })];
    const { editor } = await open();
    await click("Test set #2");
    expect(button(useOne).getAttribute("aria-disabled")).toBe("true");
    expect(button(useOne).title).toBe("This printing is unavailable.");
    await click(useOne);
    expect(editor.moveCopy).not.toHaveBeenCalled();
  });

  it("names the boards in full, moves the row, and closes when it leaves the deck", async () => {
    const { editor, calls } = await open();
    const boards = container.querySelector('[role="group"][aria-label="Move card to board"]')!;
    expect([...boards.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
      "Mainboard",
      "Sideboard",
      "Maybeboard",
      "Commander",
    ]);
    expect(button("Mainboard").getAttribute("aria-pressed")).toBe("true");
    await click("Sideboard");
    expect(editor.moveBoard).toHaveBeenCalledExactlyOnceWith(entryId(1), "sideboard");
    await click("Increase Fixture quantity");
    await click("Decrease Fixture quantity");
    expect(editor.changeQuantity.mock.calls).toEqual([
      [entryId(1), 1],
      [entryId(1), -1],
    ]);
    expect(calls.close).not.toHaveBeenCalled();
    await click("Remove");
    expect(editor.remove).toHaveBeenCalledExactlyOnceWith(entryId(1));
    expect(calls.close).toHaveBeenCalledTimes(1);
  });

  it("gives the commander no quantity buttons", async () => {
    await open({ entries: [entry(1, 1, 1, "commander")] });
    expect(button("Commander").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[aria-label^="Quantity"]')).toBeNull();
    expect(button("Remove")).toBeTruthy();
  });

  it("shows a failed save with Retry", async () => {
    const { editor } = await open({ saveState: "failed" });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Changes not saved");
    await click("Retry");
    expect(editor.retrySave).toHaveBeenCalledTimes(1);
  });

  it("steps with the arrow keys and closes with Escape", async () => {
    const { calls } = await open();
    const press = (key: string) =>
      act(async () => void button("Close card").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    await press("ArrowRight");
    await press("ArrowLeft");
    expect(calls.step.mock.calls).toEqual([[1], [-1]]);
    await act(
      async () => void container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })),
    );
    expect(calls.close).toHaveBeenCalledTimes(1);
  });
});

describe("a list that can't be edited", () => {
  const readOnly = () =>
    deckCardNavigationEntries({ version: { entries: [entry(1, 1, 4)] } } as DeckDocument).map((item) => ({
      ...item,
      editable: false,
    }));

  it.each(["deck", "precon"] as const)("only shows another printing in a %s", async (owner) => {
    const { editor, calls } = await open({ owner, items: readOnly() });
    expect(container.querySelector('[aria-label="Deck card editing"]')).toBeNull();
    await click("Test set #2");
    expect(calls.show).toHaveBeenLastCalledWith(id(2), entryId(1));
    expect(pressedTile()).toBe("Test set #2");
    expect(button(useOne)).toBeUndefined();
    expect(editor.moveCopy).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("offers a wished card for a deck or a binder, and not for the wishlist again", async () => {
    const { calls } = await open({ owner: "wishlist", items: readOnly() });
    const names = [...container.querySelectorAll(".card-view-actions button")].map((item) => item.textContent);
    expect(names).toContain("Add to deck");
    expect(names).toContain("Add to binder");
    expect(names).not.toContain("Add to wishlist");
    await click("Test set #2");
    expect(calls.show).toHaveBeenLastCalledWith(id(2), entryId(1));
    expect(writes).toEqual([]);
  });
});

describe("a deck token", () => {
  it("keeps the chosen Japanese printing in the row and shows the picked English printing", async () => {
    tokenListing = () =>
      Response.json({ options: [tokenPrinting(1), tokenPrinting(2), tokenPrinting(3), tokenPrinting(4, "ja")] });
    const chosenJapanese: DeckCardNavigation = {
      ...token,
      entryId: id(4),
      oracleId: id(4),
      printingId: id(4),
    };
    const { editor } = await open({ items: [chosenJapanese] });
    expect(tiles()).toEqual(["Token set #T4, Japanese", "Token set #T1", "Token set #T2", "Token set #T3"]);
    expect(pressedTile()).toBe("Token set #T4, Japanese");
    await click("Token set #T2");
    await click(useIt);
    expect(editor.saveTokenPrinting).toHaveBeenCalledExactlyOnceWith(
      { relatedScryfallId: id(4), name: "Treasure", typeLine: "Token Artifact — Treasure" },
      {
        relatedScryfallId: id(2),
        name: "Treasure",
        typeLine: "Token Artifact — Treasure",
        image: { printingId: id(2), faceIndex: -1 },
      },
    );
    expect(tiles()).toEqual(["Token set #T4, Japanese", "Token set #T1", "Token set #T2", "Token set #T3"]);
    expect(pressedTile()).toBe("Token set #T2");
    expect(container.querySelector(".card-view-art img")?.getAttribute("src")).toBe(`/api/images/${id(2)}/-1/small`);
  });

  it("keeps the printing a saved token choice replaced in the row", async () => {
    tokenListing = () =>
      Response.json({ options: [tokenPrinting(1), tokenPrinting(2), tokenPrinting(3), tokenPrinting(4, "ja")] });
    const savedChoice: DeckCardNavigation = {
      ...token,
      entryId: id(2),
      oracleId: id(2),
      printingId: id(2),
      replaces: id(4),
    };
    await open({ items: [savedChoice] });
    expect(tiles()).toEqual(["Token set #T2", "Token set #T1", "Token set #T3", "Token set #T4, Japanese"]);
    expect(pressedTile()).toBe("Token set #T2");
    expect(container.textContent).toContain("#T4 · Japanese");
  });

  it("shows a picked English printing when the saved token choice had no type line", async () => {
    tokenListing = () =>
      Response.json({ options: [tokenPrinting(1), tokenPrinting(2), tokenPrinting(3), tokenPrinting(4, "ja")] });
    const chosenNoTypeLine: DeckCardNavigation = {
      entryId: id(4),
      name: "Treasure",
      oracleId: id(4),
      quantity: 1,
      printingLocked: true,
      editable: false,
      board: "mainboard",
      printingId: id(4),
      token: true,
      tokenEditable: true,
    };
    const { editor } = await open({ items: [chosenNoTypeLine] });
    await click("Token set #T2");
    await click(useIt);
    expect(editor.saveTokenPrinting).toHaveBeenCalledExactlyOnceWith(
      { relatedScryfallId: id(4), name: "Treasure" },
      {
        relatedScryfallId: id(2),
        name: "Treasure",
        typeLine: "Token Artifact — Treasure",
        image: { printingId: id(2), faceIndex: -1 },
      },
    );
    expect(tiles()).toEqual(["Token set #T4, Japanese", "Token set #T1", "Token set #T2", "Token set #T3"]);
    expect(pressedTile()).toBe("Token set #T2");
    expect(container.querySelector(".card-view-art img")?.getAttribute("src")).toBe(`/api/images/${id(2)}/-1/small`);
  });

  it("shows a saved token printing without a type line from its exact printing read", async () => {
    tokenListing = () => Response.json({ options: [tokenPrinting(1), tokenPrinting(3)] });
    exactRead = () => Response.json(exactToken(2));
    const savedChoice: DeckCardNavigation = {
      entryId: id(2),
      name: "Treasure",
      oracleId: id(2),
      quantity: 1,
      printingLocked: true,
      editable: false,
      board: "mainboard",
      printingId: id(2),
      token: true,
      tokenEditable: true,
    };
    await open({ items: [savedChoice] });
    expect(container.querySelector("dialog")?.getAttribute("aria-label")).toBe("Treasure");
    expect(container.querySelector(".card-view-art img")?.getAttribute("src")).toBe(`/api/images/${id(2)}/-1/small`);
  });

  it("lists the token's printings and replaces the token with the chosen one", async () => {
    const { editor, calls } = await open({ items: [token] });
    expect(tiles()).toEqual(["Token set #T1", "Token set #T2"]);
    expect(pressedTile()).toBe("Token set #T1");
    await click(useIt);
    await click("Token set #T2");
    expect(editor.saveTokenPrinting).not.toHaveBeenCalled();
    await click(useIt);
    expect(editor.saveTokenPrinting).toHaveBeenCalledExactlyOnceWith(
      { relatedScryfallId: id(1), name: "Treasure", typeLine: "Token Artifact — Treasure" },
      {
        relatedScryfallId: id(2),
        name: "Treasure",
        typeLine: "Token Artifact — Treasure",
        image: { printingId: id(2), faceIndex: -1 },
      },
    );
    expect(calls.tokenReplaced).toHaveBeenCalledExactlyOnceWith(id(1), id(2), id(2));
  });

  it("keeps the token when its new printing was not saved", async () => {
    const { editor, calls } = await open({ items: [token] });
    editor.saveTokenPrinting.mockResolvedValue("Token not saved.");
    await click("Token set #T2");
    await click(useIt);
    expect(status()).toBe("Token not saved.");
    expect(calls.tokenReplaced).not.toHaveBeenCalled();
  });

  it("keeps today's token picker behind Change printing when the list can't be read", async () => {
    tokenListing = () => Response.json({ error: "Offline" }, { status: 503 });
    exactRead = () => Response.json(exactToken());
    await open({ items: [token] });
    expect(tiles()).toEqual([]);
    await click("Change printing");
    expect(container.querySelector('[role="dialog"][aria-label="Choose a printing for Treasure"]')).not.toBeNull();
  });
});
