// @vitest-environment happy-dom
import { deckSummarySchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "./decks.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deck = deckSummarySchema.parse({
  deckId: "10000000-0000-4000-8000-000000000001",
  createdAt: "2026-10-28T10:00:00.000Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId: "20000000-0000-4000-8000-000000000001",
  revision: 1,
  title: "Ayli",
  entryCount: 1,
  commanderColors: [],
  commanderColorState: "none",
  artwork: null,
  registered: false,
});

describe("deck delete focus", () => {
  let container: HTMLDivElement;
  let root: Root;
  let deleteStatus: number;
  let remaining: (typeof deck)[];

  beforeEach(() => {
    deleteStatus = 200;
    remaining = [deck];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          if (deleteStatus === 200) remaining = [];
          return new Response("{}", { status: deleteStatus });
        }
        if (path.includes("/registered"))
          return new Response(JSON.stringify({ state: "available", registration: null }));
        if (path.startsWith("/api/decks/")) return new Response("{}", { status: 404 });
        if (path.startsWith("/api/decks")) return new Response(JSON.stringify({ decks: remaining }));
        return new Response("{}", { status: 500 });
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function deleteViaMenu() {
    await act(async () => root.render(<DecksScreen writeToken="t" />));
    const trigger = container.querySelector<HTMLButtonElement>(".deck-box-menu__trigger");
    if (!trigger) throw new Error("deck menu missing");
    await act(async () => trigger.click());
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((b) => b.textContent === "Delete")
        ?.click(),
    );
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Delete");
    if (!confirm) throw new Error("confirm sheet missing");
    await act(async () => confirm.click());
    await act(async () => new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined))));
    return trigger;
  }

  it("lands on the Decks screen after the deck is deleted, without scrolling", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await deleteViaMenu();
    expect(container.querySelector(".deck-box-menu__trigger")).toBeNull();
    const section = container.querySelector("section.decks-screen");
    expect(document.activeElement).toBe(section);
    expect(focus.mock.calls[focus.mock.contexts.lastIndexOf(section as HTMLElement)]).toEqual([
      { preventScroll: true },
    ]);
    focus.mockRestore();
  });

  it("leaves focus alone when the delete fails", async () => {
    deleteStatus = 500;
    const trigger = await deleteViaMenu();
    expect(trigger.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(container.querySelector("section.decks-screen"));
  });
});
