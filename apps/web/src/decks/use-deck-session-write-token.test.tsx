// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeletableDeck } from "./deck-screen-types.js";
import { useDeckSession } from "./use-deck-session.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deck: DeletableDeck = {
  deckId: "10000000-0000-4000-8000-00000000000a" as DeletableDeck["deckId"],
  versionId: "20000000-0000-4000-8000-00000000000a" as DeletableDeck["versionId"],
  title: "Fixture deck",
};

const json = (value: object, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("deck session write token", () => {
  let container: HTMLDivElement;
  let root: Root;
  let session!: ReturnType<typeof useDeckSession>;

  function Probe() {
    session = useDeckSession({
      deckId: "",
      writeToken: "",
      onBackToDecks: undefined,
      onSaved: undefined,
      onDeckEntriesLoaded: undefined,
      onOpenDeck: undefined,
    });
    return null;
  }

  async function mount(fetchMock: ReturnType<typeof vi.fn>) {
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<Probe />));
    await settle();
  }

  const settle = async () => {
    for (let tick = 0; tick < 6; tick++) await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function serve(health: () => Promise<Response>) {
    const deletes: RequestInit[] = [];
    const healthCalls = { count: 0 };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/health") {
        healthCalls.count += 1;
        return health();
      }
      if (path === "/api/decks") return json({ decks: [] });
      if (path === `/api/decks/${deck.deckId}`) {
        if (init?.method === "DELETE") {
          deletes.push(init);
          return new Response(null, { status: 204 });
        }
        return json({});
      }
      return json({ error: "unexpected" }, 500);
    });
    return { fetchMock, deletes, healthCalls };
  }

  it("fetches a write token before deleting a deck when the session has none", async () => {
    const { fetchMock, deletes, healthCalls } = serve(async () => json({ writeToken: "fresh-token" }));
    await mount(fetchMock);
    await act(async () => {
      await session.deleteDeckNow(deck);
    });
    await settle();
    expect(healthCalls.count).toBe(1);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.headers).toMatchObject({ "x-mtg-tool-write-token": "fresh-token" });
  });

  it("deletes once when the delete is double-clicked while the token is fetched", async () => {
    let release!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchMock, deletes, healthCalls } = serve(async () => {
      await tokenGate;
      return json({ writeToken: "fresh-token" });
    });
    await mount(fetchMock);
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = session.deleteDeckNow(deck);
      second = session.deleteDeckNow(deck);
    });
    release();
    await act(async () => {
      await Promise.all([first, second]);
    });
    await settle();
    expect(healthCalls.count).toBe(1);
    expect(deletes).toHaveLength(1);
  });
});
