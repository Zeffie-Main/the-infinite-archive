// @vitest-environment happy-dom
// Protects #1946: leaving a deck while its save runs never blocks or changes another deck, and a failure is reported.
import {
  type CatalogReviewBinding,
  type DeckDocument,
  deckDocumentSchema,
  deckEntrySchema,
  deckSummarySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "../decks.js";
import type { DeckEditorActions } from "./deck-screen-types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckA = "10000000-0000-4000-8000-00000000000a";
const deckB = "10000000-0000-4000-8000-00000000000b";
const entryOf: Record<string, string> = {
  [deckA]: "30000000-0000-4000-8000-00000000000a",
  [deckB]: "30000000-0000-4000-8000-00000000000b",
};
const unknown = { state: "unknown", reason: "not-provided" } as const;
const review: CatalogReviewBinding = {
  version: 1,
  storeId: "70000000-0000-4000-8000-000000000001",
  generationId: "70000000-0000-4000-8000-000000000002",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: "70000000-0000-4000-8000-000000000003",
};

function newDeck(deckId: string, title: string): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-12-10T00:00:00Z",
    version: {
      versionId: deckId.replace(/^1/, "2"),
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-12-10T00:00:00Z",
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries: [
        deckEntrySchema.parse({
          entryId: entryOf[deckId],
          name: `${title} card`,
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId: deckId.replace(/^1/, "4") },
          printing: { state: "unlocked" },
        }),
      ],
      preferences: {
        schemaVersion: 1,
        budget: unknown,
        collectionMode: unknown,
        availability: unknown,
        strategy: unknown,
        normalizedStrategyTags: unknown,
        powerIntent: unknown,
        complexity: unknown,
        proxies: unknown,
        infiniteCombos: unknown,
        tutors: unknown,
        reservedList: unknown,
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: unknown,
          allowedFinishes: unknown,
          conditions: unknown,
        },
        socialPolicy: neutralSocialPolicy(),
      },
    },
  });
}

/** How the service answers one held save: stored, refused, unreachable, or stored with its reply lost. */
type Answer = "ok" | "failed" | "offline" | "reply-lost";

describe("leaving a deck while its save runs", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: Record<string, DeckDocument>;
  let saves: {
    deckId: string;
    expectedCatalogReview?: CatalogReviewBinding;
    versionId?: string;
    answer: (how: Answer) => void;
  }[];
  let binding: CatalogReviewBinding;
  let offline: boolean;
  let actions: DeckEditorActions | null;
  let onBackToDecks: ReturnType<typeof vi.fn<() => void>>;

  const summaries = () =>
    Object.values(store).map(({ deckId, createdAt, version }) =>
      deckSummarySchema.parse({
        deckId,
        createdAt,
        updatedAt: "2026-12-01T12:00:00.000Z",
        versionId: version.versionId,
        revision: version.revision,
        title: version.title,
        entryCount: version.entries.length,
        commanderColors: [],
        commanderColorState: "none",
        artwork: null,
        registered: false,
      }),
    );

  const save = (deckId: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const body = JSON.parse(init.body as string) as {
        expectedActiveVersionId: string;
        expectedCatalogReview?: CatalogReviewBinding;
        document: { version: { versionId: string } };
      };
      saves.push({
        deckId,
        expectedCatalogReview: body.expectedCatalogReview,
        versionId: body.document.version.versionId,
        answer: (how) => {
          if (how === "offline") return reject(new TypeError("Failed to fetch"));
          if (how === "failed") return resolve(Response.json({ error: "Disk is full" }, { status: 500 }));
          if (body.expectedActiveVersionId !== store[deckId]!.version.versionId)
            return resolve(Response.json({ error: "Stale head" }, { status: 409 }));
          if (body.expectedCatalogReview && JSON.stringify(body.expectedCatalogReview) !== JSON.stringify(binding))
            return resolve(
              Response.json({ error: "Catalog or user state changed after preview; review again" }, { status: 409 }),
            );
          store[deckId] = deckDocumentSchema.parse(body.document);
          if (how === "reply-lost") return reject(new TypeError("Failed to fetch"));
          resolve(Response.json({ document: store[deckId], catalogReview: binding }));
        },
      });
    });

  beforeEach(() => {
    store = { [deckA]: newDeck(deckA, "Alpha"), [deckB]: newDeck(deckB, "Beta") };
    saves = [];
    binding = review;
    offline = false;
    actions = null;
    onBackToDecks = vi.fn<() => void>(() => render(""));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (offline) throw new TypeError("Failed to fetch");
        const { pathname } = new URL(path, "http://127.0.0.1");
        if (pathname === "/api/decks") return Response.json({ decks: summaries(), catalogReview: binding });
        const [, deckId, rest] = /^\/api\/decks\/([^/]+)(?:\/(.*))?$/.exec(pathname) ?? [];
        const deck = deckId ? store[deckId] : undefined;
        if (deck && !rest) return Response.json({ document: deck, catalogReview: binding });
        if (deck && rest === "versions") {
          if (init?.method === "POST") return save(deck.deckId, init);
          const { versionId, revision, previousVersionId, createdAt, title } = deck.version;
          return Response.json({
            versions: [{ versionId, revision, previousVersionId, createdAt, title, active: true }],
          });
        }
        // Card facts are not part of these cases; an unanswered read shows no message of its own.
        if (rest?.endsWith("/facts")) return new Promise<Response>(() => {});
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

  const render = (deckId: string) =>
    root.render(
      <DecksScreen
        deckId={deckId}
        writeToken="t"
        onBackToDecks={onBackToDecks}
        onOpenDeck={render}
        onEditorActionsReady={(ready) => {
          actions = ready;
        }}
      />,
    );
  const settle = async (times = 10) => {
    for (let index = 0; index < times; index++)
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  const go = async (deckId: string) => {
    await act(async () => render(deckId));
    await settle();
  };
  const answer = async (index: number, how: Answer) => {
    await act(async () => saves[index]!.answer(how));
    await settle();
  };
  const addOne = async (deckId: string) => {
    let result = "";
    await act(async () => {
      result = await actions!.changeQuantity(entryOf[deckId]!, 1);
    });
    return result;
  };
  const pastAutosaveDelay = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 450)));
  const stored = (deckId: string) => store[deckId]!.version.entries.map((entry) => entry.quantity);
  const savedDecks = () => saves.map((item) => item.deckId);
  const button = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    )!;
  const click = async (label: string) => {
    await act(async () => button(label).click());
    await settle();
  };
  const notices = () => [...document.querySelectorAll(".deck-message")].map((item) => item.textContent);
  const shownQuantity = () => container.querySelector(".deck-entry-row .deck-entry-live-quantity")?.textContent;

  /** Two changes to A: the first save is running and the second waits behind it. */
  const editTwice = async () => {
    await go(deckA);
    await addOne(deckA);
    await pastAutosaveDelay();
    expect(savedDecks()).toEqual([deckA]);
    await addOne(deckA);
  };
  const expectBetaEditable = async () => {
    expect(stored(deckB)).toEqual([1]);
    const before = saves.length;
    expect(await addOne(deckB)).toContain("Saving…");
    await pastAutosaveDelay();
    await answer(before, "ok");
    expect(savedDecks().slice(before)).toEqual([deckB]);
    expect(stored(deckB)).toEqual([2]);
  };

  it.each(["ok", "failed", "offline"] as const)(
    "opens another deck while a queued save of the first one runs (%s)",
    async (second) => {
      await editTwice();
      await go("");
      await go(deckB);
      await answer(0, "ok");
      expect(savedDecks()).toEqual([deckA, deckA]);
      await pastAutosaveDelay();
      await answer(1, second);

      expect(savedDecks()).toEqual([deckA, deckA]);
      expect(stored(deckA)).toEqual([second === "ok" ? 3 : 2]);
      expect(notices()).toHaveLength(second === "ok" ? 0 : 1);
      await expectBetaEditable();
      if (second === "ok") return;

      // The failed change is still there, and Retry saves it once.
      await click("Open deck");
      expect(notices()).toEqual([]);
      const before = saves.length;
      await click("Retry");
      await answer(before, "ok");
      expect(savedDecks().slice(before)).toEqual([deckA]);
      expect(stored(deckA)).toEqual([3]);
      expect(stored(deckB)).toEqual([2]);
    },
  );

  it("reopens the same deck while its own queued save runs", async () => {
    await editTwice();
    await go("");
    await go(deckA);
    await answer(0, "ok");
    await answer(1, "ok");
    expect(stored(deckA)).toEqual([3]);
    expect(await addOne(deckA)).toContain("Saving…");
    await pastAutosaveDelay();
    await answer(2, "ok");
    expect(stored(deckA)).toEqual([4]);
    expect(savedDecks()).toEqual([deckA, deckA, deckA]);
  });

  it("keeps the newer revision when Retry saves during the deck's own load", async () => {
    await go(deckA);
    await addOne(deckA);
    await pastAutosaveDelay();
    await answer(0, "failed");
    await go("");
    // Hold the read that starts with the reopen, so it answers with the revision from before the retry.
    const fetchNow = globalThis.fetch;
    const stale = Response.json({ document: store[deckA], catalogReview: review });
    let release = () => {};
    let held = false;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (held || path !== `/api/decks/${deckA}`) return fetchNow(path, init);
      held = true;
      return new Promise<Response>((resolve) => {
        release = () => resolve(stale);
      });
    });
    await go(deckA);
    expect(held).toBe(true);
    await click("Retry");
    await answer(1, "ok");
    await act(async () => release());
    await settle();
    expect(shownQuantity()).toBe("2");
    expect(await addOne(deckA)).toContain("Saving…");
    await pastAutosaveDelay();
    await answer(2, "ok");
    expect(stored(deckA)).toEqual([3]);
  });

  it("leaves through Back to decks once the running and queued saves finish", async () => {
    await editTwice();
    await click("Back to decks");
    expect(onBackToDecks).not.toHaveBeenCalled();
    await answer(0, "ok");
    expect(onBackToDecks).not.toHaveBeenCalled();
    await answer(1, "ok");
    expect(onBackToDecks).toHaveBeenCalledTimes(1);
    expect(stored(deckA)).toEqual([3]);
    expect(savedDecks()).toEqual([deckA, deckA]);
    await go(deckB);
    await expectBetaEditable();
  });

  it.each(["failed", "offline"] as const)(
    "stays on the deck when the save Back to decks waits for is %s",
    async (how) => {
      await go(deckA);
      await addOne(deckA);
      await pastAutosaveDelay();
      await click("Back to decks");
      await answer(0, how);
      expect(onBackToDecks).not.toHaveBeenCalled();
      expect(container.querySelector(".deck-save-failure")).not.toBeNull();
      expect(notices()).toEqual([]);
      expect(savedDecks()).toEqual([deckA]);
    },
  );

  it("does not pull the user back when they already opened another deck", async () => {
    await editTwice();
    await click("Back to decks");
    await go(deckB);
    await answer(0, "ok");
    await answer(1, "ok");
    expect(onBackToDecks).not.toHaveBeenCalled();
    expect(stored(deckA)).toEqual([3]);
    await expectBetaEditable();
  });

  const rename = async (title: string) => {
    await go(deckA);
    await click("Edit deck name");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Deck name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, title);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save deck name");
    expect(savedDecks()).toEqual([deckA]);
  };

  it.each([
    ["ok", 1],
    ["failed", 0],
  ] as const)("waits for a running rename before Back to decks leaves (%s)", async (how, left) => {
    await rename("Alpha two");
    await click("Back to decks");
    expect(onBackToDecks).not.toHaveBeenCalled();
    await answer(0, how);
    expect(onBackToDecks).toHaveBeenCalledTimes(left);
    expect(store[deckA]!.version.title).toBe(how === "ok" ? "Alpha two" : "Alpha");
  });

  it.each(["failed", "offline"] as const)("reports one %s save after leaving and opens that deck", async (how) => {
    await go(deckA);
    await addOne(deckA);
    await go("");
    offline = how === "offline";
    await answer(0, how);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("“Alpha”");
    expect(notices()[0]).toContain("kept");
    // Outside the Decks screen, which is hidden while another tab is open.
    expect(document.querySelector(".deck-message")!.parentElement).toBe(document.body);
    offline = false;
    await click("Open deck");
    expect(notices()).toEqual([]);
    expect(container.querySelector(".deck-save-failure")).not.toBeNull();
    expect(shownQuantity()).toBe("2");
    expect(stored(deckA)).toEqual([1]);
    expect(savedDecks()).toEqual([deckA]);
  });

  it("stays quiet when a save that lost its reply did land", async () => {
    await go(deckA);
    await addOne(deckA);
    await go("");
    await answer(0, "reply-lost");
    expect(notices()).toEqual([]);
    expect(stored(deckA)).toEqual([2]);
    expect(savedDecks()).toEqual([deckA]);
  });

  it("reports a rename that failed after leaving without claiming it was kept", async () => {
    await rename("Alpha two");
    await go(deckB);
    await answer(0, "failed");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("“Alpha”");
    expect(notices()[0]).not.toContain("kept");
    await click("Dismiss");
    expect(notices()).toEqual([]);
    await expectBetaEditable();
  });

  it("leaves the open deck alone when another deck's rename is refused as stale", async () => {
    await rename("Alpha two");
    store[deckA] = { ...store[deckA]!, version: { ...store[deckA]!.version, versionId: deckB as never } };
    await go(deckB);
    await answer(0, "ok");
    expect(notices()).toHaveLength(1);
    await expectBetaEditable();
  });

  it("shows a failed rename once in the title error and returns focus to the title input", async () => {
    await go(deckA);
    await click("Edit deck name");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Deck name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Alpha two");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    offline = true;
    await click("Save deck name");
    await settle();
    const message = "The app's local service is not running. Restart The Infinite Archive, then try again.";
    expect(container.querySelector("#deck-title-error")?.textContent).toBe(message);
    expect(notices()).toEqual([]);
    expect(document.querySelector(".deck-action-notice")).toBeNull();
    expect(container.textContent?.split(message)).toHaveLength(2);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(input);
  });

  it("resends once when the head is unchanged and only the reference epoch moved", async () => {
    await go(deckA);
    binding = { ...review, referenceEpoch: "2" };
    await addOne(deckA);
    await pastAutosaveDelay();
    expect(savedDecks()).toEqual([deckA]);
    await answer(0, "ok");
    expect(savedDecks()).toEqual([deckA, deckA]);
    expect(saves.map((item) => item.expectedCatalogReview?.referenceEpoch)).toEqual(["1", "2"]);
    expect(saves[0]?.versionId).toBeDefined();
    expect(saves[1]?.versionId).toBe(saves[0]?.versionId);
    await answer(1, "ok");
    expect(stored(deckA)).toEqual([2]);
    expect(store[deckA]!.version.versionId).toBe(saves[0]?.versionId);
    expect(container.querySelector(".deck-save-failure")).toBeNull();
  });

  it("does not resend when the head advanced to another version", async () => {
    await go(deckA);
    const original = store[deckA]!;
    store[deckA] = deckDocumentSchema.parse({
      ...original,
      version: {
        ...original.version,
        versionId: "20000000-0000-4000-8000-0000000000aa",
        revision: 2,
        previousVersionId: original.version.versionId,
        entries: original.version.entries.map((entry) => ({ ...entry, quantity: 3 })),
      },
    });
    await addOne(deckA);
    await pastAutosaveDelay();
    await answer(0, "ok");
    expect(savedDecks()).toEqual([deckA]);
    expect(stored(deckA)).toEqual([3]);
    expect(container.querySelector(".deck-save-failure")?.textContent).toContain(
      "This deck was saved elsewhere (revision 2)",
    );
  });

  it("does not resend when another card data field differs", async () => {
    await go(deckA);
    binding = { ...review, generationId: "another-generation" };
    await addOne(deckA);
    await pastAutosaveDelay();
    await answer(0, "ok");
    expect(savedDecks()).toEqual([deckA]);
    expect(stored(deckA)).toEqual([1]);
    const failure = container.querySelector(".deck-save-failure");
    expect(failure?.textContent).toContain("The card data changed since you started editing.");
    expect(failure?.textContent).toContain("Retry on current catalog");
  });

  it("stops after one automatic resend when the second write is also refused", async () => {
    await go(deckA);
    binding = { ...review, referenceEpoch: "2" };
    await addOne(deckA);
    await pastAutosaveDelay();
    await answer(0, "ok");
    expect(savedDecks()).toEqual([deckA, deckA]);
    binding = { ...review, referenceEpoch: "3" };
    await answer(1, "ok");
    expect(savedDecks()).toEqual([deckA, deckA]);
    expect(stored(deckA)).toEqual([1]);
    expect(container.querySelector(".deck-save-failure")?.textContent).toContain(
      "The card data changed since you started editing.",
    );
  });

  it("resends a direct rename once when only the reference epoch moved", async () => {
    await go(deckA);
    binding = { ...review, referenceEpoch: "2" };
    await click("Edit deck name");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Deck name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Alpha two");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save deck name");
    expect(savedDecks()).toEqual([deckA]);
    expect(saves[0]?.expectedCatalogReview?.referenceEpoch).toBe("1");
    await answer(0, "ok");
    expect(savedDecks()).toEqual([deckA, deckA]);
    expect(saves[1]?.expectedCatalogReview?.referenceEpoch).toBe("2");
    expect(saves[1]?.versionId).toBe(saves[0]?.versionId);
    await answer(1, "ok");
    expect(store[deckA]!.version.title).toBe("Alpha two");
    expect(stored(deckA)).toEqual([1]);
    expect(container.querySelector(".deck-save-failure")).toBeNull();
  });
});
