// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteRegisteredCardsSheet, DisassembleOptionsSheet, type RegistrationDeck } from "./registration-sheets.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  readApiJson: vi.fn(),
  writeApiJson: vi.fn(),
  parseWire: vi.fn((_schema: unknown, value: unknown) => value),
}));
vi.mock("../api/client.js", () => api);

describe("direct disassemble entry point", () => {
  it("opens the three choices with no refusal box", () => {
    const html = renderToString(
      <DisassembleOptionsSheet
        copies={2}
        model="copies"
        deleteCardsAvailable
        onMove={() => {}}
        onNewDeck={() => {}}
        onDeleteCards={() => {}}
        onClose={() => {}}
      />,
    );
    expect(html).toContain("Disassemble deck");
    expect(html).toContain("(2 cards)");
    expect(html).toContain("Move cards");
    expect(html).toContain("Build a new deck");
    expect(html).toContain("Delete cards");
    expect(html).not.toContain("This deck is in your collection");
    expect(html).not.toContain("Delete “");
  });
});

describe("registered deck delete confirmation names the deck", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    api.readApiJson.mockReset();
    api.writeApiJson.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const settle = async () => {
    for (let tick = 0; tick < 5; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };

  it("names each same-count deck and closes without deleting on Cancel and Escape", async () => {
    api.readApiJson.mockImplementation(async () => ({ state: "available", registration: { copyCount: 2 } }));
    api.writeApiJson.mockResolvedValue({});
    const decks = [
      {
        deckId: "10000000-0000-4000-8000-000000000001",
        versionId: "20000000-0000-4000-8000-000000000001",
        title: "Ayli, Eternal Pilgrim",
      },
      {
        deckId: "10000000-0000-4000-8000-000000000002",
        versionId: "20000000-0000-4000-8000-000000000002",
        title: "Brakk, the Fist of Progress",
      },
    ] as RegistrationDeck[];
    const onClose = [vi.fn(), vi.fn()];
    await act(async () =>
      root.render(
        <>
          {decks.map((deck, index) => (
            <DeleteRegisteredCardsSheet
              key={deck.deckId}
              deck={deck}
              writeToken="t"
              onDone={vi.fn()}
              onClose={onClose[index]!}
            />
          ))}
        </>,
      ),
    );
    await settle();

    const dialogs = [...container.querySelectorAll<HTMLDialogElement>("dialog")];
    expect(dialogs).toHaveLength(2);
    for (const [index, deck] of decks.entries()) {
      const dialog = dialogs[index]!;
      expect(dialog.getAttribute("aria-label")).toBe(`Delete cards from ${deck.title}`);
      expect(dialog.querySelector(".sheet-title")?.textContent).toBe(`Delete cards from ${deck.title}`);
      expect(dialog.querySelector(".sheet-body")?.textContent).toContain(deck.title);
    }

    const cancel = [...dialogs[0]!.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Cancel",
    )!;
    await act(async () => cancel.click());
    expect(onClose[0]).toHaveBeenCalledTimes(1);
    expect(onClose[1]).not.toHaveBeenCalled();

    await act(async () => void dialogs[1]!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(onClose[1]).toHaveBeenCalledTimes(1);

    expect(api.writeApiJson).not.toHaveBeenCalled();
  });
});
